import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { parity } from "./config.js";
import type { OfflineIssuer } from "./issuer.js";

export interface TargetExit {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
}

export interface Target {
    /** Loopback port the target was asked to bind. */
    readonly port: number;
    /** http://127.0.0.1:<port> */
    readonly origin: string;
    /** MCP endpoint, http://127.0.0.1:<port>/mcp */
    readonly url: URL;
    /** Everything the target wrote to stdout and stderr so far. */
    output(): string;
    /** Send a signal and wait for exit; resolves with the exit status. */
    signal(signal: NodeJS.Signals, timeoutMs?: number): Promise<TargetExit>;
    /** Stop the target if it is still running (SIGTERM, then SIGKILL). */
    stop(): Promise<void>;
}

/** Placeholder that refuses connections immediately; never a real database. */
export function stubUnreachableDatabaseUrl(port: number): string {
    return `postgresql://parity_unreachable@127.0.0.1:${port}/parity_unreachable`;
}

async function bindLoopback(port: number): Promise<number | undefined> {
    const server = createServer();
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", resolve);
        });
    } catch {
        return undefined;
    }
    const address = server.address();
    await new Promise<void>(resolve => server.close(() => resolve()));
    return address && typeof address !== "string" ? address.port : undefined;
}

/**
 * A currently free loopback port: OS-assigned (ephemeral) by default, or a free
 * port from PARITY_PORT_RANGE when set, so parallel work can keep clear of
 * reserved ranges.
 */
export async function getFreeLoopbackPort(): Promise<number> {
    if (parity.portRange) {
        const { first, last } = parity.portRange;
        const span = last - first + 1;
        const offset = Math.floor(Math.random() * span);
        for (let index = 0; index < span; index++) {
            const port = await bindLoopback(first + (offset + index) % span);
            if (port !== undefined) return port;
        }
        throw new Error(`No free loopback port in PARITY_PORT_RANGE ${first}-${last}.`);
    }
    const port = await bindLoopback(0);
    if (port === undefined) throw new Error("No free loopback port.");
    return port;
}

/** Whether a fresh listener can bind the port on loopback (that is, the target released it). */
export async function canBindLoopbackPort(port: number): Promise<boolean> {
    const server = createServer();
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", resolve);
        });
        return true;
    } catch {
        return false;
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

function waitForExit(child: ChildProcess): Promise<TargetExit> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
}

/**
 * Start the target from the configured command with the parity environment:
 * MCP_HOST, MCP_PORT, OAUTH_ISSUER, OAUTH_AUDIENCE, DATABASE_URL, LOG_LEVEL,
 * and NODE_EXTRA_CA_CERTS. Ready once protected-resource metadata answers.
 *
 * DATABASE_URL is always set explicitly so the target never falls back to a
 * developer database from the inherited environment or a project .env file.
 */
export async function startTarget(issuer: OfflineIssuer, options: { databaseUrl?: string } = {}): Promise<Target> {
    const port = await getFreeLoopbackPort();
    const databaseUrl = options.databaseUrl ?? parity.databaseUrl ?? stubUnreachableDatabaseUrl(await getFreeLoopbackPort());
    const child = spawn("/bin/sh", ["-c", parity.command], {
        cwd: parity.cwd,
        env: {
            ...process.env,
            MCP_HOST: "127.0.0.1",
            MCP_PORT: String(port),
            OAUTH_ISSUER: issuer.issuer,
            OAUTH_AUDIENCE: issuer.audience,
            DATABASE_URL: databaseUrl,
            LOG_LEVEL: "info",
            NODE_ENV: "production",
            NODE_EXTRA_CA_CERTS: issuer.certificateFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr?.setEncoding("utf8").on("data", chunk => { output += chunk; });
    const exited = waitForExit(child);
    const origin = `http://127.0.0.1:${port}`;

    const target: Target = {
        port,
        origin,
        url: new URL("/mcp", origin),
        output: () => output,
        async signal(signal, timeoutMs = 10_000) {
            child.kill(signal);
            const timer = delay(timeoutMs).then(() => { throw new Error(`Target did not exit within ${timeoutMs}ms of ${signal}.`); });
            return Promise.race([exited, timer]);
        },
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.kill("SIGTERM");
            const finished = await Promise.race([exited.then(() => true), delay(5000).then(() => false)]);
            if (!finished) {
                child.kill("SIGKILL");
                await exited;
            }
        },
    };

    const deadline = Date.now() + parity.startupTimeoutMs;
    let processExit: TargetExit | undefined;
    void exited.then(exit => { processExit = exit; });
    while (Date.now() < deadline) {
        if (processExit) {
            throw new Error(`Target exited during startup (code ${processExit.code}, signal ${processExit.signal}). Output:\n${output}`);
        }
        try {
            const response = await fetch(new URL("/.well-known/oauth-protected-resource", origin), { signal: AbortSignal.timeout(1000) });
            await response.body?.cancel();
            if (response.ok) return target;
        } catch {
            // Not listening yet.
        }
        await delay(100);
    }
    await target.stop();
    throw new Error(`Target was not ready within ${parity.startupTimeoutMs}ms. Output:\n${output}`);
}
