import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { closeSharedDatabase } from "../database/shared.js";
import { createLogger, loggingLevel, type DiagnosticLogger } from "../diagnostics/logger.js";
import { createApplication, mcpEndpoint, type MountAuthentication } from "./application.js";
import { serverConfiguration, type ServerConfiguration } from "./config.js";
import { loadXmcpHandler, type McpHandler } from "./xmcp-adapter.js";

const defaultShutdownGraceMs = 10_000;

export interface StartOptions {
    readonly logger?: DiagnosticLogger;
    readonly logLevel?: string;
    /** Defaults to the xmcp adapter build in .xmcp/adapter. */
    readonly mcpHandler?: McpHandler;
    /**
     * Bearer authentication for the MCP endpoint; src/index.ts always supplies
     * the production gate. When omitted (host tests only), /mcp is unauthenticated.
     */
    readonly mountAuthentication?: MountAuthentication;
    /** How long in-flight requests may finish before their connections are cut. */
    readonly shutdownGraceMs?: number;
    /** Resources released after the listener closes; defaults to the shared database. */
    readonly closeResources?: () => Promise<void>;
}

export interface RunningServer {
    readonly url: URL;
    close(): Promise<void>;
}

/** Bind the host app to loopback on exactly the configured port. */
export async function startServer(configuration: ServerConfiguration, options: StartOptions = {}): Promise<RunningServer> {
    // Validate callers too, rather than trusting only the process entry point.
    const { host, port } = serverConfiguration({
        MCP_HOST: configuration.host,
        MCP_PORT: String(configuration.port),
    });
    const level = loggingLevel(options.logLevel ?? process.env.LOG_LEVEL);
    const logger = options.logger ?? createLogger(level);
    const mcpHandler = options.mcpHandler ?? loadXmcpHandler();
    const closeResources = options.closeResources ?? closeSharedDatabase;
    const shutdownGraceMs = options.shutdownGraceMs ?? defaultShutdownGraceMs;

    const app = createApplication({
        logger,
        mcpHandler,
        mountAuthentication: options.mountAuthentication,
    });
    const listener = createServer(app);
    let shuttingDown = false;

    // Every open socket with the requests on it that have not been answered yet.
    const connections = new Map<Socket, Set<IncomingMessage>>();

    listener.on("connection", (socket: Socket) => {
        connections.set(socket, new Set());

        socket.once("close", () => {
            connections.delete(socket);
        });
    });

    /**
     * Close sockets that have not delivered a complete request: silent
     * connections, partial headers and bodies still arriving. Neither close()
     * nor closeIdleConnections() ends them, so they would otherwise hold
     * shutdown until the grace timeout. A request whose body has fully arrived
     * is being handled and is left to drain.
     */
    const closeUndeliveredConnections = () => {
        for (const [socket, pending] of connections) {
            const handling = [...pending].some(request => request.complete);

            if (handling) {
                continue;
            }

            // A finished response may still be flushing; let it reach the client.
            if (pending.size === 0 && socket.writableLength > 0) {
                socket.destroySoon();
            } else {
                socket.destroy();
            }
        }
    };

    // Responses that have not emitted "close". Each request's completion event
    // is written on that close, which Node can emit after the server's own
    // close callback; shutdown waits for them so its event is the last record.
    const openResponses = new Set<ServerResponse>();
    let responsesSettled: (() => void) | undefined;

    const allResponsesClosed = () => new Promise<void>(resolve => {
        if (openResponses.size === 0) {
            resolve();

            return;
        }

        responsesSettled = resolve;
    });

    listener.on("request", (request, response) => {
        const pending = connections.get(request.socket);

        pending?.add(request);
        openResponses.add(response);

        response.once("close", () => {
            pending?.delete(request);
            openResponses.delete(response);

            if (openResponses.size === 0) {
                responsesSettled?.();
            }
        });

        // Keep-alive sockets stay open after an in-flight response unless they
        // are closed once idle; otherwise close() would wait for the grace timeout.
        response.once("finish", () => {
            if (shuttingDown) {
                setImmediate(() => {
                    listener.closeIdleConnections();
                    closeUndeliveredConnections();
                });
            }
        });
    });

    try {
        await new Promise<void>((resolve, reject) => {
            const failed = (error: Error) => {
                reject(error);
            };

            // A taken port is an error, never a fallback to another port.
            listener.once("error", failed);
            listener.listen({ port, host, exclusive: true }, () => {
                listener.off("error", failed);
                resolve();
            });
        });
    } catch (error) {
        await closeResources();

        throw error;
    }

    const address = listener.address();

    if (!address || typeof address === "string") {
        throw new Error("Local listener did not receive a TCP address.");
    }

    logger.event({ event: "startup", component: "server", port: address.port });

    let closing: Promise<void> | undefined;

    return {
        url: new URL(`http://${host}:${address.port}${mcpEndpoint}`),
        close(): Promise<void> {
            closing ??= (async () => {
                shuttingDown = true;

                // Stop accepting connections; in-flight requests may finish.
                const closed = new Promise<void>((resolve, reject) => {
                    listener.close(error => (error ? reject(error) : resolve()));
                });

                listener.closeIdleConnections();
                closeUndeliveredConnections();

                const deadline = setTimeout(() => {
                    listener.closeAllConnections();
                }, shutdownGraceMs);

                try {
                    await closed;
                    await allResponsesClosed();
                } finally {
                    clearTimeout(deadline);

                    try {
                        await closeResources();
                    } finally {
                        logger.event({ event: "shutdown", component: "server" });
                        await logger.flush();
                    }
                }
            })();

            return closing;
        },
    };
}
