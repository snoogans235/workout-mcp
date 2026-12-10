import { createServer } from "node:http";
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

    // Keep-alive sockets stay open after an in-flight response unless they are
    // closed once idle; otherwise close() would wait for the grace timeout.
    listener.on("request", (_request, response) => {
        response.once("finish", () => {
            if (shuttingDown) {
                setImmediate(() => listener.closeIdleConnections());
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

                const deadline = setTimeout(() => {
                    listener.closeAllConnections();
                }, shutdownGraceMs);

                try {
                    await closed;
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
