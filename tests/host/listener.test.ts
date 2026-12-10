import assert from "node:assert/strict";
import { connect } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer, type StartOptions } from "../../src/host/listener.js";

function capturedLogger() {
    let text = "";
    const destination = new Writable({
        write(chunk, _encoding, callback) {
            text += chunk.toString();
            callback();
        },
    });

    return {
        logger: createLogger("info", destination),
        events: () => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line).event as string),
    };
}

function stubOptions(overrides: Partial<StartOptions> = {}): StartOptions {
    return {
        logger: createLogger("silent"),
        closeResources: async () => {},
        mcpHandler: async (_request, response) => {
            response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
        },
        ...overrides,
    };
}

test("binds only the loopback address and rejects other hosts before binding", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions());

    try {
        assert.equal(server.url.hostname, "127.0.0.1");
        assert.equal(server.url.pathname, "/mcp");
    } finally {
        await server.close();
    }

    await assert.rejects(
        () => startServer({ host: "0.0.0.0" as "127.0.0.1", port: 0 }, stubOptions()),
        { message: "Set MCP_HOST to 127.0.0.1 and MCP_PORT to an integer from 0 to 65535." },
    );
});

test("a taken port fails startup instead of falling back, and releases resources", async () => {
    const occupied = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions());
    let released = 0;
    const output = capturedLogger();

    try {
        await assert.rejects(
            () => startServer({ host: "127.0.0.1", port: Number(occupied.url.port) }, stubOptions({
                logger: output.logger,
                closeResources: async () => {
                    released++;
                },
            })),
            { code: "EADDRINUSE" },
        );
        assert.equal(released, 1);
        assert.deepEqual(output.events(), []);
    } finally {
        await occupied.close();
    }
});

test("shutdown drains an in-flight keep-alive request, then closes resources and logs", async () => {
    const output = capturedLogger();
    const order: string[] = [];
    let entered!: () => void;
    const handlerEntered = new Promise<void>(resolve => {
        entered = resolve;
    });
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        logger: output.logger,
        mcpHandler: async (_request, response) => {
            entered();
            await new Promise(resolve => setTimeout(resolve, 300));
            order.push("handler_finished");
            response.status(200).json({ jsonrpc: "2.0", id: 1, result: { drained: true } });
        },
        closeResources: async () => {
            order.push("resources_closed");
        },
    }));

    const inFlight = fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "keep-alive" },
        body: "{}",
    });

    await handlerEntered;

    const started = Date.now();
    const closing = server.close();

    assert.equal(server.close(), closing, "close is idempotent");

    const response = await inFlight;

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: { drained: true } });

    await closing;

    assert.ok(Date.now() - started < 5_000, "keep-alive socket must not hold shutdown until the grace timeout");
    assert.deepEqual(order, ["handler_finished", "resources_closed"]);
    assert.deepEqual(output.events(), ["startup", "shutdown"]);

    // The port is released for reuse.
    const rebound = await startServer({ host: "127.0.0.1", port: Number(server.url.port) }, stubOptions());

    await rebound.close();
});

test("by default shutdown ends the process-wide database only after in-flight work drains", async () => {
    // The key the xmcp bundle and the host share; stated here independently.
    const databaseKey = Symbol.for("workout-mcp.database");
    const shared = globalThis as Record<symbol, unknown>;
    const order: string[] = [];
    let entered!: () => void;
    const handlerEntered = new Promise<void>(resolve => {
        entered = resolve;
    });

    shared[databaseKey] = {
        disconnect: async () => {
            order.push("database_disconnected");
        },
    };

    try {
        const server = await startServer({ host: "127.0.0.1", port: 0 }, {
            logger: createLogger("silent"),
            mcpHandler: async (_request, response) => {
                entered();
                await new Promise(resolve => setTimeout(resolve, 200));
                order.push("handler_finished");
                response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
            },
        });
        const inFlight = fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

        await handlerEntered;

        const closing = server.close();

        assert.equal((await inFlight).status, 200);
        await closing;

        assert.deepEqual(order, ["handler_finished", "database_disconnected"]);
        assert.equal(shared[databaseKey], undefined);
    } finally {
        delete shared[databaseKey];
    }
});

test("shutdown cuts a stalled request after the grace period", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({ shutdownGraceMs: 100 }));
    const socket = connect(Number(server.url.port), "127.0.0.1");

    socket.on("error", () => {
        // Shutdown may reset the incomplete request.
    });

    await new Promise<void>(resolve => socket.once("connect", () => resolve()));
    await new Promise<void>(resolve => {
        socket.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{", () => resolve());
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    const started = Date.now();

    await server.close();

    assert.ok(Date.now() - started < 2_000);

    socket.destroy();
});

test("logs the startup port and one shutdown event and flushes a delayed destination", async () => {
    let text = "";
    const destination = new Writable({
        write(chunk, _encoding, callback) {
            setImmediate(() => {
                text += chunk.toString();
                callback();
            });
        },
    });
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        logger: createLogger("info", destination),
    }));

    await server.close();

    assert.deepEqual(text.trim().split("\n").map(line => JSON.parse(line)), [
        { level: 30, event: "startup", component: "server", port: Number(server.url.port) },
        { level: 30, event: "shutdown", component: "server" },
    ]);
    assert.equal(destination.writableLength, 0);
    assert.equal(destination.destroyed, false);
});

test("repeated start and idempotent close release the same port without signal listeners", async () => {
    const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    let port = 0;

    for (let cycle = 0; cycle < 4; cycle++) {
        const server = await startServer({ host: "127.0.0.1", port }, stubOptions());

        port = Number(server.url.port);

        const closed = server.close();

        assert.equal(server.close(), closed);
        await closed;
    }

    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], listeners);
});
