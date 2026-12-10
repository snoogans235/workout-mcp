import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { Writable } from "node:stream";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer } from "../../src/host/listener.js";
import { authenticationFixture } from "../support/authentication.js";

// These tests serve the xmcp adapter build. Run `npm run build` (or
// `npm run check`) first so .xmcp/adapter/index.js reflects src/tools.

function quietLogger() {
    return createLogger("silent", new Writable({
        write(_chunk, _encoding, callback) {
            callback();
        },
    }));
}

function pinnedClient(name: string) {
    return new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
}

// Read independently of the tool so a version change cannot hide behind the build.
async function packageVersion(): Promise<string> {
    const metadata: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));

    assert.ok(metadata && typeof metadata === "object" && "version" in metadata && typeof metadata.version === "string");

    return metadata.version;
}

test("official client pinned to 2026-07-28 lists and calls the strict read-only status tool", async () => {
    // Tools fail closed without an authenticated caller, so this uses the real
    // bearer gate with a locally signed token and in-memory users.
    const authentication = await authenticationFixture();
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger: quietLogger(),
        mountAuthentication: authentication.mount,
    });
    const client = pinnedClient("verification");
    const token = await authentication.token({ scope: "workout:read" });

    try {
        await client.connect(new StreamableHTTPClientTransport(server.url, {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
        }));

        assert.equal(client.getProtocolEra(), "modern");
        assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
        assert.equal(client.getServerVersion()?.name, "workout-mcp");

        const tools = await client.listTools();

        assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ["server_status", "whoami"]);

        const status = tools.tools.find(tool => tool.name === "server_status");

        assert.ok(status);

        assert.deepEqual(
            { ...status.annotations, title: undefined },
            { title: undefined, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        );
        assert.deepEqual(status.inputSchema.properties, {});
        assert.equal(status.inputSchema.additionalProperties, false);
        assert.deepEqual(status.inputSchema.required ?? [], []);
        assert.deepEqual(status.outputSchema?.required, ["status", "service", "version"]);
        assert.equal(status.outputSchema?.additionalProperties, false);

        const expected = { status: "ok", service: "workout-mcp", version: await packageVersion() };
        const result = await client.callTool({ name: "server_status", arguments: {} });

        assert.deepEqual(result.structuredContent, expected);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);

        const omitted = await client.callTool({ name: "server_status" });

        assert.deepEqual(omitted.structuredContent, expected);

        const invalid = await client.callTool({ name: "server_status", arguments: { extra: "argument-secret-sentinel" } });

        assert.equal(invalid.isError, true);
        assert.doesNotMatch(JSON.stringify(invalid), /argument-secret-sentinel|\/Users\/|node_modules|Error:/);
    } finally {
        await client.close();
        await server.close();
    }
});

test("malformed requests, nonlocal headers, and unsupported methods fail without stack traces", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { logger: quietLogger() });

    const send = (body: string, headers: Record<string, string> = {}, method = "POST") => {
        return new Promise<{ status: number; body: string; requestId: unknown }>((resolve, reject) => {
            const call = request(server.url, {
                method,
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    ...headers,
                },
            }, response => {
                let text = "";

                response.setEncoding("utf8").on("data", chunk => {
                    text += chunk;
                });
                response.on("end", () => resolve({
                    status: response.statusCode ?? 0,
                    body: text,
                    requestId: response.headers["x-request-id"],
                }));
            });

            call.on("error", reject);
            call.end(body);
        });
    };

    try {
        for (const [response, status] of [
            [await send("{"), 400],
            [await send("{}"), 400],
            [await send("{}", { host: "remote.example" }), 403],
            [await send("{}", { origin: "https://remote.example" }), 403],
            [await send("{", { host: "remote.example" }), 403],
            [await send("{", { origin: "https://remote.example" }), 403],
            [await send("{}", { origin: "null" }), 403],
            [await send("{}", { host: "127.0.0.1.remote.example" }), 403],
            [await send("{}", { "content-type": "application/json;charset=unsupported" }), 415],
            [await send("{}", { "content-encoding": "unsupported" }), 415],
            [await send(JSON.stringify({ value: "x".repeat(120_000) })), 413],
            [await send("", {}, "PUT"), 405],
        ] as const) {
            assert.equal(response.status, status, response.body);
            assert.equal(JSON.parse(response.body).jsonrpc, "2.0");
            // Correlation runs before the Host/Origin and body checks.
            assert.match(String(response.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            assert.doesNotMatch(response.body, /node_modules|\/Users\/|Error:|DATABASE_URL|password/);
        }
    } finally {
        await server.close();
    }
});

test("the MCP endpoint grants no cross-origin access to browsers", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { logger: quietLogger() });
    // A loopback Origin passes the Host/Origin check, so the adapter's own
    // response headers decide whether a browser may read the result.
    const origin = `http://127.0.0.1:${server.url.port}`;
    const requests: RequestInit[] = [
        {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        },
        { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } },
    ];

    try {
        for (const init of requests) {
            const response = await fetch(server.url, init);

            await response.body?.cancel();

            assert.equal(response.headers.get("access-control-allow-origin"), null, `${init.method} allows cross-origin reads`);
        }
    } finally {
        await server.close();
    }
});

test("the MCP endpoint sends no Access-Control-* headers at all", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { logger: quietLogger() });
    const origin = `http://127.0.0.1:${server.url.port}`;

    try {
        const requests: RequestInit[] = [
            {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
            },
            { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } },
            { method: "GET", headers: { origin, accept: "text/event-stream" } },
        ];

        for (const init of requests) {
            const response = await fetch(server.url, init);

            await response.body?.cancel();

            const names = [...response.headers.keys()].filter(name => name.startsWith("access-control-"));

            assert.deepEqual(names, [], `${init.method} sent CORS headers`);
        }
    } finally {
        await server.close();
    }
});

function corsHeaderNames(headers: Headers): string[] {
    return [...headers.keys()].filter(name => name.startsWith("access-control-"));
}

test("requests without an Origin also receive no Access-Control-* headers", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { logger: quietLogger() });
    const requests: RequestInit[] = [
        {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        },
        { method: "OPTIONS" },
        { method: "GET", headers: { accept: "text/event-stream" } },
    ];

    try {
        for (const init of requests) {
            const response = await fetch(server.url, init);

            await response.body?.cancel();

            assert.deepEqual(corsHeaderNames(response.headers), [], `${init.method} sent CORS headers`);
        }
    } finally {
        await server.close();
    }
});

test("CORS stripping keeps the handler's other headers, status text, and multi-value headers", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger: quietLogger(),
        mcpHandler: async (_request, response) => {
            response
                .setHeader("x-multi", ["first", "second"])
                .setHeader("Access-Control-Allow-Origin", "*");
            response.appendHeader("x-multi", "third");
            response.appendHeader("access-control-expose-headers", "x-multi");
            response.set("x-express-set", "kept");
            response.writeHead(201, "Custom Created", {
                "content-type": "application/json",
                "x-from-writehead": "kept",
                "ACCESS-CONTROL-MAX-AGE": "86400",
            });
            response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        },
    });

    try {
        const reply = await new Promise<{ status?: number; statusMessage?: string; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
            const call = request(server.url, { method: "POST", headers: { "content-type": "application/json" } }, response => {
                let body = "";

                response.setEncoding("utf8").on("data", chunk => {
                    body += chunk;
                });
                response.on("end", () => resolve({
                    status: response.statusCode,
                    statusMessage: response.statusMessage,
                    headers: response.headers,
                    body,
                }));
            });

            call.on("error", reject);
            call.end("{}");
        });

        assert.equal(reply.status, 201);
        assert.equal(reply.statusMessage, "Custom Created");
        assert.equal(reply.headers["x-multi"], "first, second, third");
        assert.equal(reply.headers["x-express-set"], "kept");
        assert.equal(reply.headers["x-from-writehead"], "kept");
        assert.equal(reply.headers["content-type"], "application/json");
        assert.deepEqual(Object.keys(reply.headers).filter(name => name.startsWith("access-control-")), []);
        assert.deepEqual(JSON.parse(reply.body), { jsonrpc: "2.0", id: 1, result: {} });
    } finally {
        await server.close();
    }
});

test("CORS stripping is limited to the MCP endpoint", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger: quietLogger(),
        mcpHandler: async (_request, response) => {
            response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
        },
        // A future public route, such as protected-resource metadata, may need CORS.
        mountAuthentication: app => {
            app.get("/.well-known/oauth-protected-resource", (_request, response) => {
                response.setHeader("access-control-allow-origin", "*");
                response.json({ resource: "https://api.example" });
            });
        },
    });

    try {
        const metadata = await fetch(new URL("/.well-known/oauth-protected-resource", server.url));

        assert.equal(metadata.headers.get("access-control-allow-origin"), "*");
        assert.deepEqual(await metadata.json(), { resource: "https://api.example" });
    } finally {
        await server.close();
    }
});

test("modern stateless requests neither require nor return a reusable protocol session", async () => {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { logger: quietLogger() });

    try {
        for (const session of [undefined, "caller-supplied-session"]) {
            const client = pinnedClient("stateless-verification");

            try {
                await client.connect(new StreamableHTTPClientTransport(server.url, {
                    fetch: async (url, init) => {
                        const headers = new Headers(init?.headers);

                        if (session) {
                            headers.set("mcp-session-id", session);
                        }

                        const response = await fetch(url, { ...init, headers });

                        assert.equal(response.headers.get("mcp-session-id"), null);

                        return response;
                    },
                }));

                assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["server_status", "whoami"]);
            } finally {
                await client.close();
            }
        }
    } finally {
        await server.close();
    }
});

test("the authentication seam runs after Host/Origin checks and before the xmcp handler", async () => {
    const calls: string[] = [];
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger: quietLogger(),
        mcpHandler: async (_request, response) => {
            calls.push("handler");
            response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
        },
        mountAuthentication: (app, endpoint) => {
            app.get("/.well-known/oauth-protected-resource", (_request, response) => {
                response.json({ resource: "https://api.example" });
            });
            app.use(endpoint, (request, response, next) => {
                calls.push(`auth:${typeof request.body}`);

                if (request.headers.authorization !== "Bearer fixture") {
                    response.status(401).json({ error: "invalid_token" });

                    return;
                }

                next();
            });
        },
    });
    // node:http rather than fetch: fetch does not let callers set Host.
    const post = (headers: Record<string, string>) => new Promise<{ status: number }>((resolve, reject) => {
        const call = request(server.url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
        }, response => {
            response.resume();
            response.on("end", () => resolve({ status: response.statusCode ?? 0 }));
        });

        call.on("error", reject);
        call.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    });

    try {
        assert.equal((await post({ host: "remote.example" })).status, 403);
        assert.equal((await post({ origin: "https://remote.example" })).status, 403);
        assert.deepEqual(calls, []);

        assert.equal((await post({})).status, 401);
        assert.deepEqual(calls, ["auth:object"]);

        assert.equal((await post({ authorization: "Bearer fixture" })).status, 200);
        assert.deepEqual(calls, ["auth:object", "auth:object", "handler"]);

        const metadata = await fetch(new URL("/.well-known/oauth-protected-resource", server.url));

        assert.deepEqual(await metadata.json(), { resource: "https://api.example" });
    } finally {
        await server.close();
    }
});

test("handler failures return a generic JSON-RPC error and a safe failure log", async () => {
    let text = "";
    const logger = createLogger("info", new Writable({
        write(chunk, _encoding, callback) {
            text += chunk.toString();
            callback();
        },
    }));
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger,
        mcpHandler: async () => {
            throw new Error("private-handler-sentinel");
        },
    });

    try {
        const response = await fetch(server.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        const body = await response.text();
        const requestId = response.headers.get("x-request-id");

        assert.equal(response.status, 500);
        assert.match(requestId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.deepEqual(JSON.parse(body), {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal server error", data: { code: "INTERNAL_ERROR", requestId } },
        });
    } finally {
        await server.close();
    }

    assert.doesNotMatch(text, /private-handler-sentinel/);

    const correlated = text.trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.requestId);

    assert.deepEqual(correlated.map(entry => entry.event), ["application_failed", "request_failed"]);
    assert.equal(new Set(correlated.map(entry => entry.requestId)).size, 1);
});

test("composition imports open no listener or database connection", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { Server, Socket } from "node:net";
        Server.prototype.listen = function () { throw new Error("Unexpected listener"); };
        Socket.prototype.connect = function () { throw new Error("Unexpected connection"); };
        const { createLogger } = await import("./src/diagnostics/logger.ts");
        const { createApplication } = await import("./src/host/application.ts");
        await import("./src/host/listener.ts");
        createApplication({ logger: createLogger("silent"), mcpHandler: async () => {} });
    `], { encoding: "utf8", timeout: 5000 });

    assert.equal(result.status, 0, result.stderr);
});
