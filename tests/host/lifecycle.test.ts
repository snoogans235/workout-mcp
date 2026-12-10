import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { test } from "node:test";
import { startServer } from "../../src/host/listener.js";
import { loadXmcpHandler } from "../../src/host/xmcp-adapter.js";

// Entry-point tests need the adapter build and the compiled host (npm run build).
const entrypoints = [["--import", "tsx", "src/index.ts"], ["dist/index.js"]];

const unusedEnvironment = {
    MCP_HOST: "127.0.0.1",
    MCP_PORT: "0",
    DATABASE_URL: "postgresql://unused-database-sentinel@127.0.0.1:1/workout",
    OAUTH_ISSUER: "https://issuer.example/",
    OAUTH_AUDIENCE: "https://api.example",
};

for (const entrypoint of entrypoints) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        test(`${entrypoint.at(-1)} handles ${signal} when startup is announced`, () => {
            // Deliver at the announcement itself, before startServer's promise can
            // resume the entry point. This makes the readiness ordering deterministic.
            const injection = `
                import assert from "node:assert/strict";
                const write = process.stdout.write;
                const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
                process.once("beforeExit", () => {
                    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], listeners);
                });
                process.stdout.write = function (chunk, ...args) {
                    if (String(chunk).includes('"event":"startup"')) {
                        process.stdout.write = write;
                        assert.ok(process.listenerCount(${JSON.stringify(signal)}) > 0, "Startup announced before signal handling was ready");
                        process.emit(${JSON.stringify(signal)});
                        process.emit(${JSON.stringify(signal)});
                        process.emit(${JSON.stringify(signal === "SIGINT" ? "SIGTERM" : "SIGINT")});
                    }
                    return write.call(this, chunk, ...args);
                };
            `;
            const result = spawnSync(process.execPath, [
                "--import",
                `data:text/javascript,${encodeURIComponent(injection)}`,
                ...entrypoint,
            ], {
                env: { ...process.env, ...unusedEnvironment },
                encoding: "utf8",
                timeout: 10_000,
            });

            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.signal, null);
            assert.equal(result.stderr, "");

            const events = result.stdout.trim().split("\n").map(line => JSON.parse(line).event);

            assert.deepEqual(events, ["startup", "shutdown"]);
        });

        test(`${entrypoint.at(-1)} ${signal} after a served call exits cleanly and permits rebinding`, async () => {
            const child = spawn(process.execPath, entrypoint, {
                env: { ...process.env, ...unusedEnvironment },
                stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            let selected: URL | undefined;

            try {
                const code = await new Promise<number | null>((resolve, reject) => {
                    const deadline = setTimeout(() => {
                        child.kill("SIGKILL");
                        reject(new Error("Server lifecycle check timed out."));
                    }, 10_000);

                    child.stdout.on("data", chunk => {
                        stdout += chunk;

                        const match = stdout.match(/"port":(\d+)/);

                        if (match && !selected) {
                            selected = new URL(`http://127.0.0.1:${match[1]}/mcp`);

                            // A request through the real adapter, then the signal.
                            void fetch(selected, {
                                method: "POST",
                                headers: {
                                    "content-type": "application/json",
                                    accept: "application/json, text/event-stream",
                                },
                                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
                            }).finally(() => child.kill(signal));
                        }
                    });
                    child.stderr.on("data", chunk => {
                        stderr += chunk;
                    });
                    child.on("error", error => {
                        clearTimeout(deadline);
                        reject(error);
                    });
                    child.on("exit", exitCode => {
                        clearTimeout(deadline);
                        resolve(exitCode);
                    });
                });

                assert.equal(code, 0, stderr);
                assert.equal(stderr, "");
                assert.ok(selected);
                assert.doesNotMatch(stdout, /unused-database-sentinel|DATABASE_URL|\/Users\//);
                // The unauthenticated call is refused (401), so its completion event is request_failed.
                assert.deepEqual(stdout.trim().split("\n").map(line => JSON.parse(line).event), ["startup", "request_failed", "shutdown"]);

                const rebound = await startServer({ host: "127.0.0.1", port: Number(selected.port) }, {
                    mcpHandler: async () => {},
                    closeResources: async () => {},
                    logLevel: "silent",
                });

                await rebound.close();
            } finally {
                if (child.exitCode === null) {
                    child.kill("SIGKILL");
                }
            }
        });
    }
}

// A tools/call body as the official client pinned to 2026-07-28 sends it.
const statusCall = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
        name: "server_status",
        arguments: {},
        _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "lifecycle", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
        },
    },
});

/** Headers and half of the body: the request never reaches the application. */
function halfSentCall(port: number): string {
    const half = Math.floor(statusCall.length / 2);

    return [
        "POST /mcp HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        "Accept: application/json, text/event-stream",
        "MCP-Protocol-Version: 2026-07-28",
        "Mcp-Method: tools/call",
        "Mcp-Name: server_status",
        `Content-Length: ${Buffer.byteLength(statusCall)}`,
        "",
        statusCall.slice(0, half),
    ].join("\r\n");
}

// Connections that have not delivered a complete request are closed at once;
// they never wait for the grace period. Draining a request that is already
// being handled is covered in tests/host/listener.test.ts and, through the
// real adapter, in tests/authentication.
for (const entrypoint of entrypoints) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const [description, payload, expectedEvents] of [
            ["a half-sent MCP request", halfSentCall, ["startup", "request_failed", "shutdown"]],
            ["a connected socket that sent nothing", () => "", ["startup", "shutdown"]],
        ] as const) {
            test(`${entrypoint.at(-1)} ${signal} with ${description} exits promptly and releases the port`, async () => {
                const child = spawn(process.execPath, entrypoint, {
                    env: { ...process.env, ...unusedEnvironment },
                    stdio: ["ignore", "pipe", "pipe"],
                });
                let stdout = "";
                let stderr = "";

                child.stdout.on("data", chunk => {
                    stdout += chunk;
                });
                child.stderr.on("data", chunk => {
                    stderr += chunk;
                });

                const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));

                try {
                    const port = await new Promise<number>((resolve, reject) => {
                        const deadline = setTimeout(() => reject(new Error("Startup timed out.")), 10_000);

                        child.stdout.on("data", () => {
                            const match = stdout.match(/"port":(\d+)/);

                            if (match) {
                                clearTimeout(deadline);
                                resolve(Number(match[1]));
                            }
                        });
                    });
                    const socket = connect(port, "127.0.0.1");

                    socket.on("error", () => {
                        // Shutdown may reset the incomplete request.
                    });

                    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));

                    await new Promise<void>(resolve => socket.once("connect", () => resolve()));

                    const text = payload(port);

                    if (text) {
                        socket.write(text);
                    }

                    await new Promise(resolve => setTimeout(resolve, 200));

                    const started = Date.now();

                    child.kill(signal);

                    assert.equal(await exited, 0, stderr);

                    const elapsed = Date.now() - started;

                    assert.ok(elapsed < 3_000, `exit took ${elapsed} ms`);
                    await closed;
                    assert.equal(stderr, "");
                    // A request whose headers arrived is cut before it finishes: request_failed.
                    assert.deepEqual(stdout.trim().split("\n").map(line => JSON.parse(line).event), expectedEvents);

                    const rebound = await startServer({ host: "127.0.0.1", port }, {
                        mcpHandler: async () => {},
                        closeResources: async () => {},
                        logLevel: "silent",
                    });

                    await rebound.close();
                } finally {
                    if (child.exitCode === null) {
                        child.kill("SIGKILL");
                    }
                }
            });
        }
    }
}

test("invalid configuration and occupied ports fail without exposing values or stacks", async () => {
    const occupied = await startServer({ host: "127.0.0.1", port: 0 }, {
        mcpHandler: async () => {},
        closeResources: async () => {},
        logLevel: "silent",
    });

    try {
        for (const entrypoint of entrypoints) {
            for (const configuration of [
                { MCP_HOST: "127.0.0.1", MCP_PORT: "private-configuration-sentinel" },
                { MCP_HOST: "127.0.0.1", MCP_PORT: "0", LOG_LEVEL: "private-configuration-sentinel" },
                { MCP_HOST: "0.0.0.0", MCP_PORT: "0" },
                { MCP_HOST: "127.0.0.1", MCP_PORT: occupied.url.port },
            ]) {
                const result = spawnSync(process.execPath, entrypoint, {
                    env: { ...process.env, ...configuration },
                    encoding: "utf8",
                    timeout: 10_000,
                });

                assert.equal(result.status, 1);
                assert.equal(result.stdout, "");
                assert.deepEqual(JSON.parse(result.stderr), {
                    level: 50,
                    event: "startup_failed",
                    component: "configuration",
                    errorCode: "CONFIGURATION_INVALID",
                    cause: "invalid_configuration",
                });
                assert.doesNotMatch(result.stderr, /private-configuration-sentinel|\/Users\/|node_modules|Error:|DATABASE_URL/);
            }
        }
    } finally {
        await occupied.close();
    }
});

test("a missing adapter build fails to load with a safe message", () => {
    assert.throws(() => loadXmcpHandler("/nonexistent/.xmcp/adapter/index.js"), { code: "MODULE_NOT_FOUND" });
});
