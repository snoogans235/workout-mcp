import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { after, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { ApplicationError } from "../../src/diagnostics/errors.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer, type RunningServer } from "../../src/host/listener.js";
import { authenticationFixture, type AuthenticationFixtureOptions } from "../support/authentication.js";

// Request correlation and safe diagnostics (WOR-27) through the built xmcp
// adapter (npm run build:tools), the real host, and the real bearer and scope
// gates, with in-memory users instead of PostgreSQL.

const PROTOCOL_VERSION = "2026-07-28";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALLOWED_FIELDS = new Set(["level", "event", "component", "port", "requestId", "durationMs", "errorCode", "retryable", "cause"]);

interface LogEntry {
    readonly level: number;
    readonly event: string;
    readonly requestId?: string;
    readonly [field: string]: unknown;
}

/** A logger at `level` whose newline-delimited JSON output the test reads back. */
function capturedLogger(level: "debug" | "info" | "trace" = "debug") {
    let text = "";
    const logger = createLogger(level, new Writable({
        write(chunk, _encoding, callback) {
            text += chunk.toString();
            callback();
        },
    }));

    return {
        logger,
        text: () => text,
        entries: (): LogEntry[] => text.trim() ? text.trim().split("\n").map(line => JSON.parse(line) as LogEntry) : [],
    };
}

interface Exchange {
    readonly status: number;
    readonly requestId: string | null;
}

const clients: Client[] = [];

after(async () => {
    for (const client of clients) {
        await client.close().catch(() => {});
    }
});

/** The official client pinned to the modern protocol, recording each HTTP exchange. */
async function connect(server: RunningServer, token: string, extraHeaders: Record<string, string> = {}) {
    const exchanges: Exchange[] = [];
    const client = new Client({ name: "request-diagnostics", version: "1.0.0" }, { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } });

    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(server.url, {
        fetch: async (url, init) => {
            const headers = new Headers(init?.headers);

            headers.set("authorization", `Bearer ${token}`);

            for (const [name, value] of Object.entries(extraHeaders)) {
                headers.set(name, value);
            }

            const response = await fetch(url, { ...init, headers });

            exchanges.push({ status: response.status, requestId: response.headers.get("x-request-id") });

            return response;
        },
    }));

    return { client, exchanges };
}

async function startHost(logger: ReturnType<typeof createLogger>, options: AuthenticationFixtureOptions = {}) {
    const authentication = await authenticationFixture(options);
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger,
        closeResources: async () => {},
        mountAuthentication: authentication.mount,
    });

    return { authentication, server };
}

/** The JSON-RPC tool result of a single-message reply, sent as JSON or one SSE event. */
function toolResult(text: string): { isError?: boolean; content?: Array<{ text?: string }> } {
    const payload = text.trimStart().startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "");

    return (JSON.parse(payload) as { result: { isError?: boolean; content?: Array<{ text?: string }> } }).result;
}

function completionEvents(entries: readonly LogEntry[]) {
    return entries.filter(entry => entry.event === "request_completed" || entry.event === "request_failed");
}

describe("request ids", () => {
    test("every authenticated exchange carries a distinct server-owned UUID that replaces a supplied one", async () => {
        const output = capturedLogger();
        const { authentication, server } = await startHost(output.logger);

        try {
            const { client, exchanges } = await connect(server, await authentication.token(), { "x-request-id": "caller-supplied" });

            await client.callTool({ name: "server_status", arguments: {} });
            await client.callTool({ name: "server_status", arguments: {} });

            const ids = exchanges.map(exchange => exchange.requestId);

            assert.ok(ids.length >= 2);

            for (const id of ids) {
                assert.match(id ?? "", UUID_V4);
            }

            assert.equal(new Set(ids).size, ids.length);
        } finally {
            await server.close();
        }

        // One completion event per exchange, under the id its header carried.
        const completions = completionEvents(output.entries());

        assert.equal(new Set(completions.map(entry => entry.requestId)).size, completions.length);
        assert.ok(completions.every(entry => entry.event === "request_completed" && entry.level === 30 && entry.component === "server"));
        assert.ok(completions.every(entry => typeof entry.durationMs === "number" && entry.durationMs >= 0));
        assert.doesNotMatch(output.text(), /caller-supplied/);
    });

    test("one completion event per request, failed for 401, 403, and parse errors and completed for tool errors", async () => {
        const output = capturedLogger();
        const failure = new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database");
        const { authentication, server } = await startHost(output.logger, {
            lookupDisplayName: async () => {
                throw failure;
            },
        });
        const expected: Array<{ requestId: string | null; event: string }> = [];

        const send = async (token: string | undefined, body: string) => {
            const response = await fetch(server.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    ...(token ? { authorization: `Bearer ${token}` } : {}),
                },
                body,
            });
            const text = await response.text();
            const requestId = response.headers.get("x-request-id");

            assert.match(requestId ?? "", UUID_V4);
            expected.push({ requestId, event: response.status < 400 ? "request_completed" : "request_failed" });

            return { status: response.status, text, requestId };
        };

        const whoami = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });

        try {
            assert.equal((await send(undefined, whoami)).status, 401);
            assert.equal((await send(await authentication.token({ scope: "workout:write" }), whoami)).status, 403);
            assert.equal((await send(undefined, "{")).status, 400);

            const toolError = await send(await authentication.token(), whoami);

            assert.equal(toolError.status, 200);

            const result = toolResult(toolError.text);

            assert.equal(result.isError, true);
            assert.equal(JSON.parse(result.content?.[0]?.text ?? "").requestId, toolError.requestId);
        } finally {
            await server.close();
        }

        const entries = output.entries();
        const completions = completionEvents(entries);

        assert.equal(completions.length, expected.length);

        for (const { requestId, event } of expected) {
            const matching = completions.filter(entry => entry.requestId === requestId);

            assert.equal(matching.length, 1, `${event} for ${requestId}`);
            assert.equal(matching[0].event, event);
        }

        assert.deepEqual(entries.filter(entry => entry.event === "application_failed").map(entry => entry.requestId), [expected.at(-1)?.requestId]);
    });
});

describe("tool failures through real xmcp tools", () => {
    for (const [name, failure, definition, component] of [
        [
            "an unavailable dependency",
            new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", { cause: new Error("cause-sentinel") }),
            ErrorDefinitions.DEPENDENCY_UNAVAILABLE,
            "database",
        ],
        ["an unexpected exception", new Error("raw-exception-sentinel"), ErrorDefinitions.INTERNAL_ERROR, "application"],
    ] as const) {
        test(`${name} gives the same request id in the header, the tool error, and one application_failed record`, async () => {
            const output = capturedLogger();
            const { authentication, server } = await startHost(output.logger, {
                lookupDisplayName: async () => {
                    throw failure;
                },
            });
            let requestId: string | null | undefined;

            try {
                const { client, exchanges } = await connect(server, await authentication.token());

                const result = await client.callTool({ name: "whoami", arguments: {} });

                requestId = exchanges.at(-1)?.requestId;
                assert.match(requestId ?? "", UUID_V4);
                assert.equal(result.isError, true);
                assert.deepEqual(result.content, [{
                    type: "text",
                    text: JSON.stringify({ code: definition.code, message: definition.message, retryable: definition.retryable, requestId }),
                }]);
            } finally {
                await server.close();
            }

            const failures = output.entries().filter(entry => entry.event === "application_failed");

            assert.deepEqual(failures, [{
                level: 50,
                requestId,
                event: "application_failed",
                component,
                errorCode: definition.code,
                retryable: definition.retryable,
                cause: definition.cause,
            }]);
        });
    }

    test("concurrent failing calls keep their own correlation across asynchronous work", async () => {
        const output = capturedLogger("info");
        const { authentication, server } = await startHost(output.logger, {
            lookupDisplayName: async () => {
                await new Promise<void>(resolve => setImmediate(resolve));

                throw new ApplicationError(ErrorDefinitions.CONFIGURATION_INVALID, "configuration");
            },
        });
        const pairs: Array<{ header: string | null | undefined; body: string }> = [];

        try {
            await Promise.all(Array.from({ length: 6 }, async () => {
                const { client, exchanges } = await connect(server, await authentication.token());

                const result = await client.callTool({ name: "whoami", arguments: {} });
                const content = result.content as Array<{ text: string }>;
                const error = JSON.parse(content[0].text) as { requestId: string };

                pairs.push({ header: exchanges.at(-1)?.requestId, body: error.requestId });
            }));
        } finally {
            await server.close();
        }

        const ids = pairs.map(pair => pair.body);

        assert.ok(pairs.every(pair => pair.header === pair.body));
        assert.equal(new Set(ids).size, 6);

        const failures = output.entries().filter(entry => entry.event === "application_failed");

        assert.deepEqual(failures.map(entry => entry.requestId).sort(), [...ids].sort());
        assert.ok(failures.every(entry => entry.errorCode === "CONFIGURATION_INVALID" && entry.component === "configuration"));
    });
});

describe("log privacy", () => {
    test("logs hold only allow-listed fields: no tokens, claims, arguments, results, or raw exception messages", async () => {
        const output = capturedLogger("trace");
        const sentinels = {
            subject: "fixture|subject-claim-sentinel",
            claim: "profile-claim-sentinel",
            argument: "argument-sentinel",
            displayName: "result-display-name-sentinel",
            exception: "raw-exception-sentinel postgresql://user:password-sentinel@db/workout",
            header: "header-sentinel",
        };
        const tokens: string[] = [];
        let fail = false;
        const { authentication, server } = await startHost(output.logger, {
            lookupDisplayName: async () => {
                if (fail) {
                    throw new Error(sentinels.exception, { cause: new Error(sentinels.exception) });
                }

                return sentinels.displayName;
            },
        });

        try {
            const token = await authentication.token({ sub: sentinels.subject, extra: { name: sentinels.claim } });

            tokens.push(token);

            const { client } = await connect(server, token, { "x-request-id": sentinels.header, cookie: sentinels.header });

            // A successful result, a rejected argument, and a failed lookup.
            const success = await client.callTool({ name: "whoami", arguments: {} });

            assert.match(JSON.stringify(success), new RegExp(sentinels.displayName));

            const rejected = await client.callTool({ name: "whoami", arguments: { userId: sentinels.argument } });

            assert.equal(rejected.isError, true);

            fail = true;

            const failed = await client.callTool({ name: "whoami", arguments: {} });

            assert.equal(failed.isError, true);
            assert.doesNotMatch(JSON.stringify(failed), /sentinel|postgresql/);

            // Refused before any tool runs: a bad token and a missing scope.
            const writeOnly = await authentication.token({ sub: sentinels.subject, scope: "workout:write" });

            tokens.push(writeOnly);

            for (const authorization of [`Bearer ${writeOnly}`, `Bearer not-a-token-${sentinels.claim}`]) {
                await fetch(server.url, {
                    method: "POST",
                    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
                    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "whoami", arguments: { note: sentinels.argument } } }),
                });
            }
        } finally {
            await server.close();
        }

        const text = output.text();
        const entries = output.entries();

        assert.ok(entries.some(entry => entry.event === "request_completed"));
        assert.ok(entries.some(entry => entry.event === "request_failed"));
        assert.ok(entries.some(entry => entry.event === "application_failed"));

        for (const entry of entries) {
            assert.deepEqual(Object.keys(entry).filter(key => !ALLOWED_FIELDS.has(key)), [], JSON.stringify(entry));
        }

        for (const secret of [...Object.values(sentinels), ...tokens, "sentinel", "postgresql", "Bearer", "eyJ", "issuer.example", "whoami", "Error", "stack"]) {
            assert.ok(!text.includes(secret), `logs must not contain ${secret.slice(0, 16)}`);
        }
    });

    test("development diagnostics name an unhandled failure without its message, and tool failures print nothing", async () => {
        const output = capturedLogger();
        const previousEnvironment = process.env.NODE_ENV;
        const printed: unknown[][] = [];
        const originals = { error: console.error, warn: console.warn, log: console.log, info: console.info };

        process.env.NODE_ENV = "development";

        for (const method of ["error", "warn", "log", "info"] as const) {
            console[method] = (...values: unknown[]) => {
                printed.push(values);
            };
        }

        const authentication = await authenticationFixture({
            lookupDisplayName: async () => {
                throw new Error("dev-tool-sentinel");
            },
        });
        const failing = await startServer({ host: "127.0.0.1", port: 0 }, {
            logger: output.logger,
            closeResources: async () => {},
            mcpHandler: async () => {
                throw new Error("dev-handler-sentinel");
            },
        });
        const serving = await startServer({ host: "127.0.0.1", port: 0 }, {
            logger: output.logger,
            closeResources: async () => {},
            mountAuthentication: authentication.mount,
        });

        try {
            const response = await fetch(failing.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

            assert.equal(response.status, 500);

            const reply = await fetch(serving.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${await authentication.token()}`,
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
            });

            assert.equal(toolResult(await reply.text()).isError, true);
        } finally {
            Object.assign(console, originals);

            if (previousEnvironment === undefined) {
                delete process.env.NODE_ENV;
            } else {
                process.env.NODE_ENV = previousEnvironment;
            }

            await failing.close();
            await serving.close();
        }

        assert.deepEqual(printed, [["[/mcp unhandled error]"]]);
        assert.doesNotMatch(output.text(), /sentinel/);
    });
});
