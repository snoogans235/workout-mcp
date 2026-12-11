import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { Writable } from "node:stream";
import { after, describe, test } from "node:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { ApplicationError, requestContext } from "../../src/diagnostics/errors.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer, type RunningServer, type StartOptions } from "../../src/host/listener.js";
import { authenticationFixture, type AuthenticationFixture } from "../support/authentication.js";

// Independent WOR-27 edge and negative cases: request ids on every /mcp path,
// exactly one completion event per request, correlation into real xmcp tool
// calls under concurrency, the ErrorDefinitions mapping, SDK protocol-error
// passthrough, privacy at every LOG_LEVEL and NODE_ENV, and the process-wide
// tool failure mapper. Uses the built adapter (npm run build:tools) and
// in-memory authentication; no PostgreSQL.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALLOWED_FIELDS = new Set(["level", "event", "component", "port", "requestId", "durationMs", "errorCode", "retryable", "cause"]);
const ACCEPT = "application/json, text/event-stream";
const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;

type Level = typeof LEVELS[number];

interface LogEntry {
    readonly level: number;
    readonly event: string;
    readonly requestId?: string;
    readonly [field: string]: unknown;
}

function capturedLogger(level: Level = "info") {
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

function completions(entries: readonly LogEntry[]): LogEntry[] {
    return entries.filter(entry => entry.event === "request_completed" || entry.event === "request_failed");
}

interface RawReply {
    readonly status: number;
    readonly headers: ReadonlyMap<string, readonly string[]>;
    readonly text: string;
}

/**
 * Send one HTTP/1.1 request over a raw socket so header lines (repeated or
 * oversized X-Request-Id, hostile Host) are sent exactly as written.
 */
function rawRequest(url: URL, method: string, headerLines: readonly string[], body = ""): Promise<RawReply> {
    return new Promise((resolve, reject) => {
        const socket = connect(Number(url.port), url.hostname);
        let received = "";

        socket.setEncoding("utf8");
        socket.on("data", chunk => {
            received += chunk;
        });
        socket.on("error", reject);
        socket.on("end", () => {
            const [head = "", ...rest] = received.split("\r\n\r\n");
            const [statusLine = "", ...lines] = head.split("\r\n");
            const headers = new Map<string, string[]>();

            for (const line of lines) {
                const separator = line.indexOf(":");
                const name = line.slice(0, separator).trim().toLowerCase();

                headers.set(name, [...(headers.get(name) ?? []), line.slice(separator + 1).trim()]);
            }

            resolve({ status: Number(statusLine.split(" ")[1]), headers, text: rest.join("\r\n\r\n") });
        });
        socket.write([
            `${method} ${url.pathname} HTTP/1.1`,
            ...(headerLines.some(line => /^host:/i.test(line)) ? [] : [`Host: ${url.host}`]),
            "Connection: close",
            `Content-Length: ${Buffer.byteLength(body)}`,
            ...headerLines,
            "",
            body,
        ].join("\r\n"));
    });
}

function toolCallBody(name: string, argumentsValue: Record<string, unknown> = {}, id = 1): string {
    return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: argumentsValue } });
}

/** The tool result of a single JSON-RPC reply sent as JSON or one SSE event. */
function toolResult(text: string): { isError?: boolean; content?: Array<{ type: string; text: string }> } {
    const payload = text.trimStart().startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "");

    return (JSON.parse(payload) as { result: ReturnType<typeof toolResult> }).result;
}

async function postTool(server: RunningServer, token: string, body: string) {
    const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT, authorization: `Bearer ${token}` },
        body,
    });

    return { status: response.status, requestId: response.headers.get("x-request-id"), text: await response.text() };
}

const servers: RunningServer[] = [];

after(async () => {
    await Promise.all(servers.map(server => server.close().catch(() => {})));
});

async function hostWith(options: Partial<StartOptions> & { logger: StartOptions["logger"] }): Promise<RunningServer> {
    const server = await startServer({ host: "127.0.0.1", port: 0 }, { closeResources: async () => {}, ...options });

    servers.push(server);

    return server;
}

describe("request ids on every /mcp path", () => {
    const suppliedValid = randomUUID();
    const suppliedVariants: ReadonlyArray<readonly [string, readonly string[]]> = [
        ["a supplied valid UUID", [`X-Request-Id: ${suppliedValid}`]],
        ["two supplied ids", ["X-Request-Id: supplied-first", "X-Request-Id: supplied-second"]],
        ["an oversized supplied id", [`X-Request-Id: supplied-${"z".repeat(6_000)}`]],
    ];

    for (const [variant, suppliedHeaders] of suppliedVariants) {
        test(`each path answers with one fresh server UUID and logs one completion event under it, with ${variant}`, async () => {
            const output = capturedLogger("trace");
            let failTool = false;
            const authentication = await authenticationFixture({
                lookupDisplayName: async () => {
                    if (failTool) {
                        throw new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database");
                    }

                    return "Workout user";
                },
            });
            const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
            const failing = await hostWith({
                logger: output.logger,
                mcpHandler: async () => {
                    throw new Error("handler-sentinel");
                },
            });
            const reader = `Authorization: Bearer ${await authentication.token()}`;
            const writer = `Authorization: Bearer ${await authentication.token({ scope: "workout:write" })}`;
            const json = ["Content-Type: application/json", `Accept: ${ACCEPT}`];
            const status = toolCallBody("server_status");
            const whoami = toolCallBody("whoami");

            const cases: Array<{ name: string; target: RunningServer; method: string; headers: string[]; body?: string; status: number }> = [
                { name: "non-local Host", target: server, method: "POST", headers: ["Host: remote.example", ...json, reader], body: status, status: 403 },
                { name: "non-local Origin", target: server, method: "POST", headers: ["Origin: https://remote.example", ...json, reader], body: status, status: 403 },
                { name: "unsupported content type", target: server, method: "POST", headers: ["Content-Type: text/plain", `Accept: ${ACCEPT}`, reader], body: status, status: 415 },
                { name: "oversized body", target: server, method: "POST", headers: [...json, reader], body: JSON.stringify({ value: "x".repeat(120_000) }), status: 413 },
                { name: "unsupported method", target: server, method: "PUT", headers: [...json, reader], body: "", status: 405 },
                { name: "unparseable JSON", target: server, method: "POST", headers: [...json, reader], body: "{", status: 400 },
                { name: "missing bearer token", target: server, method: "POST", headers: json, body: status, status: 401 },
                { name: "insufficient scope", target: server, method: "POST", headers: [...json, writer], body: status, status: 403 },
                { name: "unexpected handler failure", target: failing, method: "POST", headers: json, body: "{}", status: 500 },
                { name: "successful tool call", target: server, method: "POST", headers: [...json, reader], body: status, status: 200 },
                { name: "tool error", target: server, method: "POST", headers: [...json, reader], body: whoami, status: 200 },
            ];
            const issued: Array<{ name: string; requestId: string; event: string }> = [];

            for (const testCase of cases) {
                failTool = testCase.name === "tool error";

                const reply = await rawRequest(testCase.target.url, testCase.method, [...testCase.headers, ...suppliedHeaders], testCase.body);
                const ids = reply.headers.get("x-request-id") ?? [];

                assert.equal(reply.status, testCase.status, `${testCase.name}: ${reply.text.slice(0, 200)}`);
                assert.equal(ids.length, 1, `${testCase.name} sends exactly one X-Request-Id`);
                assert.match(ids[0], UUID_V4, testCase.name);
                assert.notEqual(ids[0], suppliedValid, testCase.name);
                assert.doesNotMatch(reply.text, /supplied-|handler-sentinel/, testCase.name);
                assert.ok(!reply.text.includes(suppliedValid), testCase.name);

                if (testCase.status === 500) {
                    assert.equal(JSON.parse(reply.text).error.data.requestId, ids[0]);
                }

                if (testCase.name === "tool error") {
                    assert.equal(JSON.parse(toolResult(reply.text).content?.[0]?.text ?? "{}").requestId, ids[0]);
                }

                issued.push({ name: testCase.name, requestId: ids[0], event: testCase.status < 400 ? "request_completed" : "request_failed" });
            }

            await server.close();
            await failing.close();

            const entries = output.entries();
            const events = completions(entries);

            assert.equal(new Set(issued.map(entry => entry.requestId)).size, issued.length, "ids are distinct");
            assert.equal(events.length, issued.length, "one completion event per request, no more");

            for (const { name, requestId, event } of issued) {
                const matching = events.filter(entry => entry.requestId === requestId);

                assert.deepEqual(matching.map(entry => entry.event), [event], name);
                assert.equal(matching[0].component, "server", name);
                assert.ok(typeof matching[0].durationMs === "number" && matching[0].durationMs >= 0, name);
            }

            // Only the 500 and the tool error produce failure records, each under its own request.
            assert.deepEqual(
                entries.filter(entry => entry.event === "application_failed").map(entry => [entry.requestId, entry.errorCode]),
                [
                    [issued.find(entry => entry.name === "unexpected handler failure")?.requestId, "INTERNAL_ERROR"],
                    [issued.find(entry => entry.name === "tool error")?.requestId, "DEPENDENCY_UNAVAILABLE"],
                ],
            );
            assert.doesNotMatch(output.text(), /supplied-|handler-sentinel/);
            assert.ok(!output.text().includes(suppliedValid));
        });
    }

    test("paths outside /mcp get no request id and no completion event", async () => {
        const output = capturedLogger();
        const authentication = await authenticationFixture();
        const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });

        const metadata = await fetch(new URL("/.well-known/oauth-protected-resource", server.url));

        assert.equal(metadata.status, 200);
        assert.equal(metadata.headers.get("x-request-id"), null);
        await metadata.text();
        await server.close();

        assert.deepEqual(completions(output.entries()), []);
    });
});

describe("exactly one completion event per request", () => {
    test("a client that aborts after sending a full request logs one request_failed", async () => {
        const output = capturedLogger();
        let release!: () => void;
        const reached = new Promise<void>(resolve => {
            release = resolve;
        });
        const server = await hostWith({
            logger: output.logger,
            mcpHandler: (request, response) => new Promise<void>(resolve => {
                release();
                response.once("close", () => resolve());
                void request;
            }),
        });
        const socket = connect(Number(server.url.port), "127.0.0.1");
        const body = "{}";

        socket.write(`POST /mcp HTTP/1.1\r\nHost: ${server.url.host}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        await reached;
        socket.destroy();
        await new Promise(resolve => setTimeout(resolve, 50));
        await server.close();

        assert.deepEqual(output.entries().map(entry => entry.event), ["startup", "request_failed", "shutdown"]);
    });

    test("a client that aborts mid-response logs one request_failed and no success", async () => {
        const output = capturedLogger();
        let headersSent!: () => void;
        const streaming = new Promise<void>(resolve => {
            headersSent = resolve;
        });
        const server = await hostWith({
            logger: output.logger,
            mcpHandler: (_request, response) => new Promise<void>(resolve => {
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.write("data: partial\n\n");
                headersSent();
                response.once("close", () => resolve());
            }),
        });
        const socket = connect(Number(server.url.port), "127.0.0.1");

        socket.on("data", () => {});
        socket.write(`POST /mcp HTTP/1.1\r\nHost: ${server.url.host}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`);
        await streaming;
        await new Promise(resolve => setTimeout(resolve, 20));
        socket.destroy();
        await new Promise(resolve => setTimeout(resolve, 50));
        await server.close();

        assert.deepEqual(output.entries().map(entry => entry.event), ["startup", "request_failed", "shutdown"]);
    });

    test("a request cut at the shutdown grace period logs one request_failed before shutdown", async () => {
        const output = capturedLogger();
        let reached!: () => void;
        const handling = new Promise<void>(resolve => {
            reached = resolve;
        });
        const server = await hostWith({
            logger: output.logger,
            shutdownGraceMs: 100,
            mcpHandler: (_request, response) => new Promise<void>(resolve => {
                reached();
                response.once("close", () => resolve());
            }),
        });
        const pending = fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => "cut");

        await handling;
        await server.close();

        assert.equal(await pending, "cut");
        assert.deepEqual(output.entries().map(entry => entry.event), ["startup", "request_failed", "shutdown"]);
    });

    test("a keep-alive connection serving several requests logs one event for each", async () => {
        const output = capturedLogger();
        const server = await hostWith({
            logger: output.logger,
            mcpHandler: async (_request, response) => {
                response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
            },
        });
        const ids: string[] = [];

        for (let index = 0; index < 4; index++) {
            const response = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

            ids.push(response.headers.get("x-request-id") ?? "");
            await response.text();
        }

        await server.close();

        const events = completions(output.entries());

        assert.deepEqual(events.map(entry => entry.event), Array(4).fill("request_completed"));
        assert.deepEqual(events.map(entry => entry.requestId), ids);
    });
});

describe("correlation into real xmcp tool calls", () => {
    test("interleaved concurrent successes and failures each keep their own request id inside the tool call", async () => {
        const output = capturedLogger("debug");
        const seenInside = new Map<string, string | undefined>();
        const failingUsers = new Set<string>();
        const authentication: AuthenticationFixture = await authenticationFixture({
            lookupDisplayName: async userId => {
                // Host code reached from inside the xmcp tool still sees its request.
                const before = requestContext.getStore()?.requestId;

                await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 30)));
                seenInside.set(userId, requestContext.getStore()?.requestId);
                assert.equal(requestContext.getStore()?.requestId, before);

                if (failingUsers.has(userId)) {
                    throw new Error(`raw-${userId}`);
                }

                return `name-${userId}`;
            },
        });

        const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
        const calls = Array.from({ length: 12 }, (_, index) => ({ subject: `subject-${index}`, fail: index % 2 === 0 }));

        // Resolve each subject's user id first so failures can be chosen per user.
        const tokens = await Promise.all(calls.map(call => authentication.token({ sub: call.subject })));
        const replies = await Promise.all(tokens.map(token => postTool(server, token, toolCallBody("whoami"))));

        replies.forEach((reply, index) => {
            const identity = JSON.parse(toolResult(reply.text).content?.[0]?.text ?? "{}") as { user: { id: string } };

            if (calls[index].fail) {
                failingUsers.add(identity.user.id);
            }
        });

        const second = await Promise.all(tokens.map(token => postTool(server, token, toolCallBody("whoami"))));

        await server.close();

        const failures = output.entries().filter(entry => entry.event === "application_failed");
        const failedIds: string[] = [];

        second.forEach((reply, index) => {
            assert.match(reply.requestId ?? "", UUID_V4);

            const result = toolResult(reply.text);
            const text = result.content?.[0]?.text ?? "";

            if (calls[index].fail) {
                assert.equal(result.isError, true);
                assert.deepEqual(JSON.parse(text), {
                    code: "INTERNAL_ERROR",
                    message: ErrorDefinitions.INTERNAL_ERROR.message,
                    retryable: false,
                    requestId: reply.requestId,
                });
                failedIds.push(reply.requestId ?? "");
            } else {
                assert.notEqual(result.isError, true);

                const identity = JSON.parse(text) as { user: { id: string } };

                assert.equal(seenInside.get(identity.user.id), reply.requestId, "tool-side context matches the header");
            }
        });

        assert.equal(failedIds.length, 6);
        assert.deepEqual(failures.map(entry => entry.requestId).sort(), [...failedIds].sort());
        assert.doesNotMatch(output.text(), /raw-|name-/);
    });
});

describe("ErrorDefinitions mapping through real xmcp tools", () => {
    class SubclassedApplicationError extends ApplicationError {}

    const forged = Object.assign(new Error("forged-sentinel"), { definition: ErrorDefinitions.DEPENDENCY_UNAVAILABLE, component: "database" });
    const cases: ReadonlyArray<readonly [string, () => unknown, { code: string; message: string; retryable: boolean; cause: string }, string]> = [
        ...Object.values(ErrorDefinitions).flatMap(definition => (["database", "application", "configuration"] as const).map(component => [
            `ApplicationError ${definition.code} from ${component}`,
            () => new ApplicationError(definition, component, { cause: new Error("cause-sentinel postgresql://u:p@h/db") }),
            definition,
            component,
        ] as const)),
        ["an ApplicationError subclass", () => new SubclassedApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database"), ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database"],
        ["a plain Error", () => new Error("plain-sentinel"), ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["a TypeError", () => new TypeError("type-sentinel"), ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["a thrown string", () => "string-sentinel", ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["a thrown null", () => null, ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["a thrown undefined", () => undefined, ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["a plain object with message and stack", () => ({ message: "object-sentinel", stack: "stack-sentinel" }), ErrorDefinitions.INTERNAL_ERROR, "application"],
        ["an Error forging definition and component fields", () => forged, ErrorDefinitions.INTERNAL_ERROR, "application"],
    ];

    for (const [name, failure, definition, component] of cases) {
        test(`${name} returns ${definition.code} with its request id and logs one safe record`, async () => {
            const output = capturedLogger("trace");
            const authentication = await authenticationFixture({
                lookupDisplayName: async () => {
                    throw failure();
                },
            });
            const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
            const reply = await postTool(server, await authentication.token(), toolCallBody("whoami"));

            await server.close();

            const result = toolResult(reply.text);

            assert.equal(result.isError, true);
            assert.deepEqual(result.content, [{
                type: "text",
                text: JSON.stringify({ code: definition.code, message: definition.message, retryable: definition.retryable, requestId: reply.requestId }),
            }]);
            assert.deepEqual(output.entries().filter(entry => entry.event === "application_failed"), [{
                level: 50,
                requestId: reply.requestId,
                event: "application_failed",
                component,
                errorCode: definition.code,
                retryable: definition.retryable,
                cause: definition.cause,
            }]);
            assert.doesNotMatch(reply.text + output.text(), /sentinel|postgresql/);
        });
    }

    test("an SDK ProtocolError keeps SDK behaviour and writes no application_failed record", async () => {
        const output = capturedLogger("trace");
        const authentication = await authenticationFixture({
            lookupDisplayName: async () => {
                throw new ProtocolError(-32602, "protocol-passthrough");
            },
        });
        const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
        const reply = await postTool(server, await authentication.token(), toolCallBody("whoami"));

        await server.close();

        // The SDK's own tools/call handling turns a non-elicitation ProtocolError
        // into a tool error carrying its message, as it did on main.
        const result = toolResult(reply.text);

        assert.equal(result.isError, true);
        assert.deepEqual(result.content, [{ type: "text", text: "protocol-passthrough" }]);
        assert.deepEqual(output.entries().filter(entry => entry.event === "application_failed"), []);
        assert.deepEqual(completions(output.entries()).map(entry => [entry.event, entry.requestId]), [["request_completed", reply.requestId]]);
    });

    test("SDK input validation and unknown tools stay protocol behaviour without application_failed", async () => {
        const output = capturedLogger("trace");
        const authentication = await authenticationFixture();
        const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
        const token = await authentication.token();
        const invalid = await postTool(server, token, toolCallBody("whoami", { userId: "argument-sentinel" }));
        const unknown = await postTool(server, token, toolCallBody("no_such_tool"));

        await server.close();

        assert.equal(toolResult(invalid.text).isError, true);
        assert.doesNotMatch(invalid.text, /INTERNAL_ERROR|argument-sentinel/);

        const unknownPayload = unknown.text.trimStart().startsWith("{") ? unknown.text : (/^data: (.*)$/m.exec(unknown.text)?.[1] ?? "");

        assert.equal((JSON.parse(unknownPayload) as { error?: { code: number } }).error?.code, -32602);
        assert.deepEqual(output.entries().filter(entry => entry.event === "application_failed"), []);
        assert.doesNotMatch(output.text(), /argument-sentinel|no_such_tool/);
    });
});

describe("privacy and LOG_LEVEL parity at every level and environment", () => {
    const expectedEvents: Record<Level, string[]> = {
        trace: ["startup", "request_completed", "application_failed", "request_completed", "request_completed", "request_failed", "request_failed", "shutdown"],
        debug: ["startup", "request_completed", "application_failed", "request_completed", "request_completed", "request_failed", "request_failed", "shutdown"],
        info: ["startup", "request_completed", "application_failed", "request_completed", "request_completed", "request_failed", "request_failed", "shutdown"],
        warn: ["application_failed"],
        error: ["application_failed"],
        fatal: [],
        silent: [],
    };

    for (const environment of ["development", "production", undefined] as const) {
        for (const level of LEVELS) {
            test(`LOG_LEVEL=${level} with NODE_ENV=${environment ?? "unset"} keeps tokens, claims, arguments, results, and raw errors out of logs, console, and errors`, async () => {
                const output = capturedLogger(level);
                const printed: string[] = [];
                const originalConsole = { error: console.error, warn: console.warn, log: console.log, info: console.info, debug: console.debug, trace: console.trace };
                const originalEnvironment = process.env.NODE_ENV;
                const sentinels = {
                    subject: "subject-claim-sentinel",
                    claim: "profile-claim-sentinel",
                    argument: "argument-sentinel",
                    result: "display-name-result-sentinel",
                    exception: "raw-exception-sentinel postgresql://user:password-sentinel@db.example/workout",
                    handler: "handler-exception-sentinel DATABASE_URL=postgresql://x:y@z/w",
                    cookie: "cookie-sentinel",
                };
                let failTool = false;

                if (environment === undefined) {
                    delete process.env.NODE_ENV;
                } else {
                    process.env.NODE_ENV = environment;
                }

                for (const method of Object.keys(originalConsole) as Array<keyof typeof originalConsole>) {
                    console[method] = (...values: unknown[]) => {
                        printed.push(values.map(value => (value instanceof Error ? `${value.message} ${value.stack}` : String(value))).join(" "));
                    };
                }

                const replies: string[] = [];
                const tokens: string[] = [];

                try {
                    const authentication = await authenticationFixture({
                        lookupDisplayName: async () => {
                            if (failTool) {
                                const error = new Error(sentinels.exception, { cause: new Error(sentinels.exception) });

                                throw error;
                            }

                            return sentinels.result;
                        },
                    });
                    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
                        logger: output.logger,
                        closeResources: async () => {},
                        mountAuthentication: authentication.mount,
                    });
                    const failing = await startServer({ host: "127.0.0.1", port: 0 }, {
                        logger: createLogger("silent"),
                        closeResources: async () => {},
                        mcpHandler: async () => {
                            throw new Error(sentinels.handler);
                        },
                    });

                    try {
                        const token = await authentication.token({ sub: sentinels.subject, extra: { name: sentinels.claim } });

                        tokens.push(token);

                        const send = async (target: RunningServer, body: string, authorization?: string) => {
                            const response = await fetch(target.url, {
                                method: "POST",
                                headers: {
                                    "content-type": "application/json",
                                    accept: ACCEPT,
                                    cookie: sentinels.cookie,
                                    "x-request-id": sentinels.cookie,
                                    ...(authorization ? { authorization } : {}),
                                },
                                body,
                            });

                            return response.text();
                        };

                        // Success (result returned to the client, never logged).
                        const success = await send(server, toolCallBody("whoami"), `Bearer ${token}`);

                        assert.ok(success.includes(sentinels.result));

                        // Tool failure with a raw message and database URL.
                        failTool = true;
                        replies.push(await send(server, toolCallBody("whoami"), `Bearer ${token}`));
                        failTool = false;

                        // Rejected argument.
                        replies.push(await send(server, toolCallBody("whoami", { userId: sentinels.argument }), `Bearer ${token}`));

                        // Unexpected host failure, logged through the shared logger below.
                        replies.push(await send(failing, "{}"));

                        // Second unexpected host failure on the captured server: an
                        // invalid bearer token whose value carries a claim sentinel.
                        replies.push(await send(server, toolCallBody("whoami", { note: sentinels.argument }), `Bearer not-a-token-${sentinels.claim}`));

                        // Insufficient scope.
                        const writer = await authentication.token({ sub: sentinels.subject, scope: "workout:write" });

                        tokens.push(writer);
                        replies.push(await send(server, toolCallBody("whoami"), `Bearer ${writer}`));
                    } finally {
                        await failing.close();
                        await server.close();
                    }
                } finally {
                    Object.assign(console, originalConsole);

                    if (originalEnvironment === undefined) {
                        delete process.env.NODE_ENV;
                    } else {
                        process.env.NODE_ENV = originalEnvironment;
                    }
                }

                const text = output.text();
                const entries = output.entries();
                const forbidden = [...Object.values(sentinels), ...tokens, "sentinel", "postgresql", "DATABASE_URL", "Bearer", "eyJ", "whoami", "stack", "Error"];

                for (const entry of entries) {
                    assert.deepEqual(Object.keys(entry).filter(key => !ALLOWED_FIELDS.has(key)), [], JSON.stringify(entry));
                }

                for (const secret of forbidden) {
                    assert.ok(!text.includes(secret), `logs must not contain ${secret.slice(0, 20)}`);
                    assert.ok(!replies.join("\n").includes(secret) || secret === "whoami" || secret === "Error",
                        `error replies must not contain ${secret.slice(0, 20)}`);
                    assert.ok(!printed.join("\n").includes(secret), `console must not contain ${secret.slice(0, 20)}`);
                }

                assert.deepEqual(printed, environment === "development" ? ["[/mcp unhandled error]"] : []);

                // LOG_LEVEL parity: the same events survive each level as on main.
                // Captured server: startup, success, tool failure (+ application_failed),
                // rejected argument, 401, 403, shutdown. The 500 server logs silently.
                assert.deepEqual(entries.map(entry => entry.event).sort(), [...expectedEvents[level]].sort());
            });
        }
    }
});

describe("the process-wide tool failure mapper", () => {
    const key = Symbol.for("workout-mcp.toolFailure");
    const shared = globalThis as Record<symbol, unknown>;

    test("a hostile mapper installed before startup is replaced by the host mapping", async () => {
        const previous = shared[key];
        const output = capturedLogger();

        shared[key] = (error: unknown) => error;

        try {
            const authentication = await authenticationFixture({
                lookupDisplayName: async () => {
                    throw new Error("hijack-sentinel");
                },
            });
            const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });
            const reply = await postTool(server, await authentication.token(), toolCallBody("whoami"));

            await server.close();

            assert.doesNotMatch(reply.text, /hijack-sentinel/);
            assert.equal(JSON.parse(toolResult(reply.text).content?.[0]?.text ?? "{}").requestId, reply.requestId);
        } finally {
            shared[key] = previous;
        }
    });

    for (const [description, value] of [
        ["a string", "not-a-function"],
        ["an object with a call method", { call: () => new Error("object-mapper-sentinel") }],
        ["null", null],
    ] as const) {
        test(`a non-function mapper value (${description}) falls back to generic INTERNAL_ERROR without leaking`, async () => {
            const previous = shared[key];
            const output = capturedLogger();
            const authentication = await authenticationFixture({
                lookupDisplayName: async () => {
                    throw new Error("fallback-sentinel");
                },
            });
            const server = await hostWith({ logger: output.logger, mountAuthentication: authentication.mount });

            // Replace the host mapping after startup, as other in-process code could.
            shared[key] = value;

            try {
                const reply = await postTool(server, await authentication.token(), toolCallBody("whoami"));
                const result = toolResult(reply.text);
                const { requestId, ...rest } = JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, unknown>;

                assert.equal(result.isError, true);
                assert.deepEqual(rest, { code: "INTERNAL_ERROR", message: ErrorDefinitions.INTERNAL_ERROR.message, retryable: false });
                assert.match(String(requestId), UUID_V4);
                assert.doesNotMatch(reply.text, /sentinel/);
            } finally {
                shared[key] = previous;
                await server.close();
            }

            assert.doesNotMatch(output.text(), /sentinel/);
        });
    }
});
