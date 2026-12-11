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
    assert.deepEqual(output.events(), ["startup", "request_completed", "shutdown"]);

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

const incompleteBody = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{";
const partialHeaders = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n";

/** Open a raw socket, send `text` (possibly nothing) and report when the server closes it. */
async function rawConnection(port: number, text: string) {
    const socket = connect(port, "127.0.0.1");

    socket.on("error", () => {
        // Shutdown may reset the incomplete request.
    });

    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));

    await new Promise<void>(resolve => socket.once("connect", () => resolve()));

    if (text) {
        await new Promise<void>(resolve => socket.write(text, () => resolve()));
    }

    // Let the server read what was sent before shutdown begins.
    await new Promise(resolve => setTimeout(resolve, 50));

    return { socket, closed };
}

// A request whose headers arrived reaches correlation and is logged as failed
// when it is cut; partial headers and silent sockets never become requests.
for (const [description, text, expectedEvents] of [
    ["an incomplete request body", incompleteBody, ["startup", "request_failed", "shutdown"]],
    ["partial request headers", partialHeaders, ["startup", "shutdown"]],
    ["a connected socket that sent nothing", "", ["startup", "shutdown"]],
] as const) {
    test(`shutdown closes ${description} at once instead of waiting for the grace period`, async () => {
        const output = capturedLogger();
        const order: string[] = [];
        let handled = 0;
        const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
            logger: output.logger,
            shutdownGraceMs: 10_000,
            mcpHandler: async (_request, response) => {
                handled++;
                response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
            },
            closeResources: async () => {
                order.push("resources_closed");
            },
        }));
        const connection = await rawConnection(Number(server.url.port), text);

        try {
            const started = Date.now();

            await server.close();

            assert.ok(Date.now() - started < 1_000, `shutdown took ${Date.now() - started} ms`);
            await connection.closed;
            assert.equal(handled, 0);
            assert.deepEqual(order, ["resources_closed"]);
            assert.deepEqual(output.events(), expectedEvents);
        } finally {
            connection.socket.destroy();
        }
    });
}

test("shutdown drains a handled request while closing an incomplete one at once", async () => {
    const order: string[] = [];
    let entered!: () => void;
    const handlerEntered = new Promise<void>(resolve => {
        entered = resolve;
    });
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        shutdownGraceMs: 10_000,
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
        headers: { "content-type": "application/json" },
        body: "{}",
    });

    await handlerEntered;

    const incomplete = await rawConnection(Number(server.url.port), incompleteBody);

    try {
        const started = Date.now();
        const closing = server.close();

        await incomplete.closed;
        order.push("incomplete_closed");

        const response = await inFlight;

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: { drained: true } });

        await closing;

        assert.ok(Date.now() - started < 5_000, `shutdown took ${Date.now() - started} ms`);
        assert.deepEqual(order, ["incomplete_closed", "handler_finished", "resources_closed"]);
    } finally {
        incomplete.socket.destroy();
    }
});

test("shutdown cuts a hanging handler after the grace period, then closes resources and logs", async () => {
    const output = capturedLogger();
    const order: string[] = [];
    let entered!: () => void;
    const handlerEntered = new Promise<void>(resolve => {
        entered = resolve;
    });
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        logger: output.logger,
        shutdownGraceMs: 300,
        mcpHandler: async () => {
            // Never responds.
            entered();
        },
        closeResources: async () => {
            order.push("resources_closed");
        },
    }));
    const hanging = fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    }).then(
        () => "answered",
        () => "cut",
    );

    await handlerEntered;

    const started = Date.now();

    await server.close();

    const elapsed = Date.now() - started;

    assert.ok(elapsed >= 250, `the handler was cut after ${elapsed} ms, before the grace period`);
    assert.ok(elapsed < 2_000, `shutdown took ${elapsed} ms`);
    assert.equal(await hanging, "cut");
    assert.deepEqual(order, ["resources_closed"]);
    assert.deepEqual(output.events(), ["startup", "request_failed", "shutdown"]);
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

const completeRequest = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";

/** Count open TCP handles so a test can check that shutdown leaves none behind. */
function openTcpHandles(): number {
    return process.getActiveResourcesInfo().filter(name => name.startsWith("TCP")).length;
}

test("shutdown closes an idle keep-alive socket at once after its response was delivered", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({ shutdownGraceMs: 10_000 }));
    const socket = connect(Number(server.url.port), "127.0.0.1");
    let reply = "";

    socket.on("error", () => {
        // Shutdown may reset the idle socket.
    });

    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    const answered = new Promise<void>(resolve => {
        socket.setEncoding("utf8").on("data", chunk => {
            reply += chunk;

            if (reply.endsWith("{}}")) {
                resolve();
            }
        });
    });

    await new Promise<void>(resolve => socket.once("connect", () => resolve()));
    socket.write(completeRequest);
    await answered;

    try {
        assert.match(reply, /^HTTP\/1\.1 200 /);
        assert.match(reply, /\r\nConnection: keep-alive\r\n/i);

        const started = Date.now();

        await server.close();

        assert.ok(Date.now() - started < 1_000, `shutdown took ${Date.now() - started} ms`);
        await closed;
    } finally {
        socket.destroy();
    }
});

test("shutdown lets a streaming response deliver every chunk before finishing", async () => {
    const order: string[] = [];
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        shutdownGraceMs: 10_000,
        mcpHandler: async (_request, response) => {
            response.status(200).setHeader("content-type", "text/event-stream");

            for (let event = 0; event < 5; event++) {
                response.write(`data: ${event}\n\n`);
                await new Promise(resolve => setTimeout(resolve, 60));
            }

            order.push("stream_ended");
            response.end();
        },
        closeResources: async () => {
            order.push("resources_closed");
        },
    }));
    const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    });

    // The headers and first event have arrived; the stream is still open.
    const closing = server.close();
    const body = await response.text();

    await closing;

    assert.equal(body, "data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\ndata: 4\n\n");
    assert.deepEqual(order, ["stream_ended", "resources_closed"]);
});

test("shutdown answers a complete pipelined request and closes a partial one without the grace period", async () => {
    let handled = 0;
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        shutdownGraceMs: 10_000,
        mcpHandler: async (_request, response) => {
            handled++;
            await new Promise(resolve => setTimeout(resolve, 150));
            response.status(200).json({ jsonrpc: "2.0", id: handled, result: {} });
        },
    }));
    const partialSecond = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{";

    for (const [description, second, answers] of [
        ["two complete requests", completeRequest, 2],
        ["a complete request followed by a partial one", partialSecond, 1],
    ] as const) {
        handled = 0;

        const socket = connect(Number(server.url.port), "127.0.0.1");
        let reply = "";

        socket.on("error", () => {
            // The partial request may be reset.
        });
        socket.setEncoding("utf8").on("data", chunk => {
            reply += chunk;
        });

        const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));

        await new Promise<void>(resolve => socket.once("connect", () => resolve()));
        socket.write(completeRequest + second);

        // Wait until every complete request has reached the handler.
        while (handled < answers) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }

        if (answers === 1) {
            const started = Date.now();

            await server.close();

            assert.ok(Date.now() - started < 2_000, `${description}: shutdown took ${Date.now() - started} ms`);
        } else {
            // Wait for both answers so the server remains usable for the next case.
            while ((reply.match(/HTTP\/1\.1 200 /g) ?? []).length < 2) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }

            socket.destroy();
        }

        await closed;

        assert.equal((reply.match(/HTTP\/1\.1 200 /g) ?? []).length, answers, description);
        assert.equal(handled, answers, description);
    }
});

test("shutdown with many concurrent undelivered sockets drains handled requests and does not wait for grace", async () => {
    const port = await (async () => {
        const probe = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions());

        await probe.close();

        return Number(probe.url.port);
    })();
    let entered = 0;
    const server = await startServer({ host: "127.0.0.1", port }, stubOptions({
        shutdownGraceMs: 10_000,
        mcpHandler: async (request, response) => {
            entered++;
            await new Promise(resolve => setTimeout(resolve, 200));
            response.status(200).json({ jsonrpc: "2.0", id: request.body.id, result: {} });
        },
    }));
    const handled = Array.from({ length: 10 }, (_, id) => fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
    }));

    while (entered < handled.length) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }

    const undelivered = await Promise.all(
        Array.from({ length: 90 }, (_, index) => rawConnection(port, [incompleteBody, partialHeaders, ""][index % 3])),
    );

    try {
        const started = Date.now();
        const closing = server.close();

        await Promise.all(undelivered.map(connection => connection.closed));

        const responses = await Promise.all(handled);

        await closing;

        assert.ok(Date.now() - started < 3_000, `shutdown took ${Date.now() - started} ms`);
        assert.deepEqual(responses.map(response => response.status), Array(10).fill(200));
        assert.deepEqual(
            await Promise.all(responses.map(async response => (await response.json()).id)),
            Array.from({ length: 10 }, (_, id) => id),
        );
    } finally {
        for (const connection of undelivered) {
            connection.socket.destroy();
        }
    }
});

test("repeated start and close with undelivered sockets leaves no listener or socket handles", async () => {
    // Let sockets from earlier tests finish closing before taking the baseline.
    await new Promise(resolve => setTimeout(resolve, 50));

    const before = openTcpHandles();
    let port = 0;

    for (let cycle = 0; cycle < 5; cycle++) {
        const server = await startServer({ host: "127.0.0.1", port }, stubOptions({ shutdownGraceMs: 10_000 }));

        port = Number(server.url.port);

        const connections = await Promise.all([incompleteBody, partialHeaders, ""].map(text => rawConnection(port, text)));

        await server.close();
        await Promise.all(connections.map(connection => connection.closed));
    }

    // Closed handles leave the active list on the next turn of the event loop.
    await new Promise(resolve => setImmediate(resolve));

    const after = openTcpHandles();

    assert.ok(after <= before, `${after} TCP handles remain open; ${before} were open before`);
});

test("shutdown does not truncate a large response that is still flushing to a slow client", {
    todo: "WOR-24 defect: Node's server.close() destroys a socket whose response has ended but is still flushing",
}, async () => {
    const size = 16 * 1024 * 1024;
    let ended!: () => void;
    const responseEnded = new Promise<void>(resolve => {
        ended = resolve;
    });
    const server = await startServer({ host: "127.0.0.1", port: 0 }, stubOptions({
        shutdownGraceMs: 10_000,
        mcpHandler: async (_request, response) => {
            response.status(200).setHeader("content-type", "application/octet-stream");
            response.setHeader("content-length", String(size));
            response.end(Buffer.alloc(size, 97));
            ended();
        },
    }));
    const socket = connect(Number(server.url.port), "127.0.0.1");
    let received = 0;

    socket.on("error", () => {
        // A truncated response may be reset.
    });

    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));

    await new Promise<void>(resolve => socket.once("connect", () => resolve()));

    // The client does not read yet, so the server's socket buffer stays full.
    socket.pause();
    socket.write(completeRequest);
    await responseEnded;

    const closing = server.close();

    await new Promise(resolve => setTimeout(resolve, 200));
    socket.on("data", chunk => {
        received += chunk.length;
    });
    socket.resume();
    await closed;
    await closing;

    assert.ok(received > size, `received ${received} bytes of a ${size}-byte body plus headers`);
});
