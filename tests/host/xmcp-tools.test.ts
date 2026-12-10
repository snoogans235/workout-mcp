import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Writable } from "node:stream";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { ApplicationError } from "../../src/diagnostics/errors.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import type { MountAuthentication } from "../../src/host/application.js";
import { startServer, type RunningServer } from "../../src/host/listener.js";
import { ToolScopeDeclarationError } from "../../src/authentication/tool-scopes.js";
import { loadXmcpHandler, type McpHandler } from "../../src/host/xmcp-adapter.js";
import {
    authenticationFixture,
    fixtureConfiguration,
    fixtureMetadataUrl,
    initialDisplayName,
    type AuthenticationFixture,
} from "../support/authentication.js";

// The in-process counterpart of the WOR-22 parity suite's database-backed
// tool cases: the built xmcp adapter (npm run build:tools) behind the real
// host, the real bearer gate and JWT verifier, and the per-tool scope gate,
// with in-memory user resolution and display names instead of PostgreSQL.

const PROTOCOL_VERSION = "2026-07-28";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LEAK_PATTERN = /node_modules|\/Users\/|\/home\/|\bat [\w.<>]+ \(|Error:|postgres(?:ql)?:\/\/|DATABASE_URL/;

interface RecordedResponse {
    readonly status: number;
    readonly headers: Headers;
}

interface ConnectedClient {
    readonly client: Client;
    readonly responses: RecordedResponse[];
}

async function packageVersion(): Promise<string> {
    const metadata = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

    return metadata.version;
}

function quietLogger() {
    return createLogger("silent", new Writable({
        write(_chunk, _encoding, callback) {
            callback();
        },
    }));
}

/** The adapter build without the host's scope gate, to exercise the in-call check. */
function ungatedAdapter(): McpHandler {
    const adapter = createRequire(import.meta.url)("../../.xmcp/adapter/index.js") as { xmcpHandler: McpHandler };

    return adapter.xmcpHandler;
}

async function startHost(options: { mountAuthentication?: MountAuthentication; mcpHandler?: McpHandler } = {}) {
    return startServer({ host: "127.0.0.1", port: 0 }, {
        logger: quietLogger(),
        closeResources: async () => {},
        ...options,
    });
}

const clients: Client[] = [];

/** The official client pinned to the modern protocol, recording every HTTP response. */
async function connect(server: RunningServer, token?: string): Promise<ConnectedClient> {
    const responses: RecordedResponse[] = [];
    const client = new Client({ name: "xmcp-tools", version: "1.0.0" }, { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } });

    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(server.url, {
        ...(token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}),
        fetch: async (url, init) => {
            const response = await fetch(url, init);

            responses.push({ status: response.status, headers: response.headers });

            return response;
        },
    }));

    return { client, responses };
}

after(async () => {
    for (const client of clients) {
        await client.close().catch(() => {});
    }
});

describe("xmcp tools behind the real host and authentication gate", () => {
    let authentication: AuthenticationFixture;
    let server: RunningServer;

    before(async () => {
        authentication = await authenticationFixture();
        server = await startHost({ mountAuthentication: authentication.mount });
    });

    after(async () => {
        await server?.close();
    });

    async function connectAs(claims: { sub?: string; scope?: string } = {}) {
        return connect(server, await authentication.token(claims));
    }

    test(`the official client negotiates the modern ${PROTOCOL_VERSION} protocol without a session`, async () => {
        const { client, responses } = await connectAs();

        await client.listTools();

        assert.equal(client.getNegotiatedProtocolVersion(), PROTOCOL_VERSION);
        assert.equal(client.getProtocolEra(), "modern");
        assert.ok(responses.length > 0);

        for (const response of responses) {
            assert.equal(response.headers.get("mcp-session-id"), null);
        }
    });

    test("tools/list publishes exactly the read-only server_status and whoami tools", async () => {
        const { client } = await connectAs();

        const { tools } = await client.listTools();

        assert.deepEqual(tools.map(tool => tool.name).sort(), ["server_status", "whoami"]);

        for (const tool of tools) {
            assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is read-only`);
            assert.equal(tool.inputSchema.type, "object");
            assert.deepEqual(tool.inputSchema.required ?? [], [], `${tool.name} takes no required arguments`);
            assert.match(tool.description ?? "", /^Requires workout:read\. /, `${tool.name} states its scope`);
        }
    });

    test("server_status reports the service and version as structured and text content", async () => {
        const { client } = await connectAs();

        const result = await client.callTool({ name: "server_status", arguments: {} });

        // The parity case pins the exact values, not just the field names.
        const expected = { status: "ok", service: "workout-mcp", version: await packageVersion() };

        assert.equal(result.isError ?? false, false);
        assert.deepEqual(result.structuredContent, expected);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
    });

    test("whoami returns the verified principal, the resolved local user, and every granted scope", async () => {
        const subject = `fixture|whoami-${Date.now()}`;
        const { client } = await connectAs({ sub: subject, scope: "openid workout:read profile" });

        const result = await client.callTool({ name: "whoami", arguments: {} });

        assert.equal(result.isError ?? false, false);

        const content = result.structuredContent as { principal: unknown; user: { id: string; displayName: string }; scopes: string[] };
        const resolution = authentication.resolutions.at(-1);

        assert.deepEqual(content.principal, { issuer: fixtureConfiguration.issuer, subject });
        assert.equal(resolution?.subject, subject);
        assert.match(content.user.id, UUID_PATTERN);
        assert.equal(content.user.displayName, initialDisplayName);
        assert.deepEqual([...content.scopes].sort(), ["openid", "profile", "workout:read"]);
        assert.deepEqual(Object.keys(content), ["principal", "user", "scopes"]);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
        assert.equal(authentication.displayNameLookups.at(-1), content.user.id, "the lookup is bound to the resolved caller");
    });

    test("whoami resolves the same local user for a returning subject and a different one for another subject", async () => {
        const subject = `fixture|returning-${Date.now()}`;
        const userIdOf = async (who: string) => {
            const { client } = await connectAs({ sub: who });
            const result = await client.callTool({ name: "whoami", arguments: {} });

            return (result.structuredContent as { user: { id: string } }).user.id;
        };

        const first = await userIdOf(subject);
        const returning = await userIdOf(subject);
        const other = await userIdOf(`${subject}-other`);

        assert.equal(returning, first);
        assert.notEqual(other, first);
    });

    test("concurrent whoami callers each see only their own principal", async () => {
        const subjects = Array.from({ length: 6 }, (_value, index) => `fixture|concurrent-${index}-${Date.now()}`);
        const connected = await Promise.all(subjects.map(subject => connectAs({ sub: subject })));

        const results = await Promise.all(connected.map(({ client }) => client.callTool({ name: "whoami", arguments: {} })));

        results.forEach((result, index) => {
            assert.equal((result.structuredContent as { principal: { subject: string } }).principal.subject, subjects[index]);
        });
    });

    test("whoami rejects caller-supplied identity arguments without echoing them", async () => {
        const { client } = await connectAs();
        const sentinel = "argument-identity-sentinel";
        const lookups = authentication.displayNameLookups.length;

        for (const argumentsValue of [
            { userId: sentinel },
            { subject: sentinel },
            { issuer: sentinel },
            { principal: { subject: sentinel } },
            { user: { id: sentinel, displayName: sentinel } },
            { scopes: [sentinel] },
        ]) {
            const result = await client.callTool({ name: "whoami", arguments: argumentsValue });

            assert.equal(result.isError, true);
            assert.ok(!JSON.stringify(result).includes(sentinel));
            assert.doesNotMatch(JSON.stringify(result), LEAK_PATTERN);
        }

        assert.equal(authentication.displayNameLookups.length, lookups, "rejected before the handler looked anything up");
    });

    test("server_status rejects unexpected arguments as a tool error without leaking internals", async () => {
        const { client } = await connectAs();
        const sentinel = "argument-secret-sentinel";

        const result = await client.callTool({ name: "server_status", arguments: { extra: sentinel } });

        assert.equal(result.isError, true);
        assert.ok(!JSON.stringify(result).includes(sentinel));
        assert.doesNotMatch(JSON.stringify(result), LEAK_PATTERN);
    });

    const denials = [
        ["workout:write", "server_status"],
        ["workout:write", "whoami"],
        ["openid", "whoami"],
        ["workout:write unknown:scope workout:readonly", "server_status"],
        ["", "whoami"],
    ] as const;

    for (const [scope, tool] of denials) {
        test(`a token granting only "${scope}" gets 403 insufficient_scope for ${tool}`, async () => {
            const { client, responses } = await connectAs({ scope });
            const lookups = authentication.displayNameLookups.length;

            await assert.rejects(() => client.callTool({ name: tool, arguments: {} }));

            const denial = responses.at(-1);

            assert.equal(denial?.status, 403);
            assert.equal(
                denial?.headers.get("www-authenticate"),
                `Bearer error="insufficient_scope", scope="workout:read", resource_metadata="${fixtureMetadataUrl}"`,
            );
            assert.equal(authentication.displayNameLookups.length, lookups, "the tool did not run");
        });
    }

    test("the 403 body names the error and the scope, as the hand-built server did", async () => {
        const token = await authentication.token({ scope: "workout:write" });
        const response = await fetch(server.url, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "server_status", arguments: {} } }),
        });

        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: "insufficient_scope", scope: "workout:read" });
    });

    test("calling an unknown tool fails as a JSON-RPC invalid-params protocol error, not a result", async () => {
        const { client, responses } = await connectAs();

        await assert.rejects(() => client.callTool({ name: "parity_unknown_tool", arguments: {} }), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal((error as { code?: unknown }).code, -32602);
            assert.doesNotMatch(error.message, LEAK_PATTERN);

            return true;
        });
        assert.equal(responses.at(-1)?.status, 200, "the protocol error travels over a successful HTTP exchange");
    });

    test("tools/list needs no application scope", async () => {
        const { client } = await connectAs({ scope: "openid" });

        const { tools } = await client.listTools();

        assert.equal(tools.length, 2);
    });

    // Parity "every authenticated response carries a distinct server-owned
    // request id", which the parity suite skips without PostgreSQL.
    test("every authenticated response carries a distinct server-owned request id", async () => {
        const { client, responses } = await connectAs();

        await client.callTool({ name: "server_status", arguments: {} });
        await client.callTool({ name: "server_status", arguments: {} });

        const ids = responses.map(response => response.headers.get("x-request-id"));

        assert.ok(ids.length >= 2);

        for (const id of ids) {
            assert.match(id ?? "", UUID_PATTERN);
        }

        assert.equal(new Set(ids).size, ids.length);
    });

    // Parity "an authenticated JSON body that is not JSON-RPC is rejected with a
    // JSON-RPC 400", including its request-id assertion.
    test("an authenticated JSON body that is not JSON-RPC is rejected with a JSON-RPC 400", async () => {
        const response = await post(server.url, await authentication.token(), "{}", { "x-request-id": "caller-supplied" });

        assert.equal(response.status, 400);
        assert.match(response.requestId ?? "", UUID_PATTERN);
        assert.equal((JSON.parse(response.text) as { jsonrpc?: string }).jsonrpc, "2.0");
        assert.doesNotMatch(response.text, LEAK_PATTERN);
    });

    test("mixed concurrent callers: readers get only their own identity and writers are refused before the tool runs", async () => {
        const stamp = Date.now();
        const callers = Array.from({ length: 10 }, (_value, index) => ({
            subject: `fixture|mixed-${index}-${stamp}`,
            scope: index % 2 === 0 ? "workout:read" : "workout:write",
        }));
        const lookups = authentication.displayNameLookups.length;

        const replies = await Promise.all(callers.map(async caller => post(
            server.url,
            await authentication.token({ sub: caller.subject, scope: caller.scope }),
            JSON.stringify(toolCall("whoami")),
        )));

        replies.forEach((reply, index) => {
            const caller = callers[index];

            if (caller.scope === "workout:read") {
                assert.equal(reply.status, 200, caller.subject);
                assert.equal(toolResult(reply.text).structuredContent?.principal.subject, caller.subject);
            } else {
                assert.equal(reply.status, 403, caller.subject);
                assert.ok(!reply.text.includes(caller.subject));
            }
        });
        assert.equal(authentication.displayNameLookups.length - lookups, 5, "only readers reached the display-name lookup");
    });

    // Each variant must either be refused with 403 before xmcp runs, or never
    // reach a tool at all (xmcp answers a protocol error); it must never reach
    // the in-call check, which would mean the HTTP gate was sidestepped.
    const call = (name: unknown, method = "tools/call") => ({ jsonrpc: "2.0", id: 1, method, params: { name, arguments: {} } });
    const sidestepAttempts: [string, string, string?][] = [
        ["a wrong-case method", JSON.stringify(call("whoami", "Tools/Call"))],
        ["a method with trailing whitespace", JSON.stringify(call("whoami", "tools/call "))],
        ["a tool name with trailing whitespace", JSON.stringify(call("whoami "))],
        ["a tool name with leading whitespace", JSON.stringify(call(" whoami"))],
        ["an upper-case tool name", JSON.stringify(call("WHOAMI"))],
        ["a missing tool name", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: {} } })],
        ["a numeric tool name", JSON.stringify(call(5))],
        ["an array tool name", JSON.stringify(call(["whoami"]))],
        ["params given as an array", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: ["whoami"] })],
        ["a duplicate name key ending in the tool", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"nope\",\"name\":\"whoami\",\"arguments\":{}}}"],
        ["a duplicate method key ending in tools/call", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"method\":\"tools/call\",\"params\":{\"name\":\"whoami\",\"arguments\":{}}}"],
        ["a name hidden under __proto__", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"__proto__\":{\"name\":\"whoami\"},\"arguments\":{}}}"],
        ["an escaped tool name", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"who\\u0061mi\",\"arguments\":{}}}"],
        ["a notification", JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "whoami", arguments: {} } })],
        ["a batch hiding the call after tools/list", JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...call("whoami"), id: 2 }])],
        ["a batch hiding the call after an unknown tool", JSON.stringify([call("nope"), { ...call("whoami"), id: 2 }])],
        ["arguments claiming scopes", JSON.stringify({ ...call("whoami"), params: { name: "whoami", arguments: { scope: "workout:read", scopes: ["workout:read"] } } })],
        ["_meta claiming auth", JSON.stringify({ ...call("whoami"), params: { name: "whoami", arguments: {}, _meta: { authInfo: { scopes: ["workout:read"] } } } })],
        ["an upper-case media type", JSON.stringify(call("whoami")), "APPLICATION/JSON"],
        ["a malformed media type parameter", JSON.stringify(call("whoami")), "application/json; charset"],
        ["a trailing media type separator", JSON.stringify(call("whoami")), "application/json;"],
        ["an unterminated quoted parameter", JSON.stringify(call("whoami")), "application/json; charset=\"utf-8"],
        ["a text/plain body", JSON.stringify(call("whoami")), "text/plain"],
        ["a JSON suffix media type", JSON.stringify(call("whoami")), "application/json-patch+json"],
    ];

    for (const [name, body, contentType] of sidestepAttempts) {
        test(`a write-only caller cannot sidestep the 403 gate with ${name}`, async () => {
            const lookups = authentication.displayNameLookups.length;

            const reply = await post(server.url, await authentication.token({ scope: "workout:write" }), body, {}, contentType);

            assert.doesNotMatch(reply.text, /INTERNAL_ERROR|Required application scope/, "the call never reached a tool");
            assert.doesNotMatch(reply.text, /"principal"/);
            assert.equal(authentication.displayNameLookups.length, lookups);

            if (reply.status === 403) {
                assert.equal(
                    reply.challenge,
                    `Bearer error="insufficient_scope", scope="workout:read", resource_metadata="${fixtureMetadataUrl}"`,
                );
            }
        });
    }

    for (const method of ["PUT", "PATCH", "DELETE"]) {
        test(`a tools/call sent with HTTP ${method} is still refused with 403`, async () => {
            const reply = await post(server.url, await authentication.token({ scope: "workout:write" }), JSON.stringify(call("whoami")), {}, undefined, method);

            assert.equal(reply.status, 403);
        });
    }
});

interface RawReply {
    readonly status: number;
    readonly challenge: string | null;
    readonly requestId: string | null;
    readonly text: string;
}

async function post(
    url: URL,
    token: string,
    body: string,
    headers: Record<string, string> = {},
    contentType = "application/json",
    method = "POST",
): Promise<RawReply> {
    const response = await fetch(url, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": contentType,
            accept: "application/json, text/event-stream",
            ...headers,
        },
        body,
    });

    return {
        status: response.status,
        challenge: response.headers.get("www-authenticate"),
        requestId: response.headers.get("x-request-id"),
        text: await response.text(),
    };
}

function toolCall(name: string, argumentsValue: Record<string, unknown> = {}) {
    return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: argumentsValue } };
}

interface WhoamiResult {
    readonly isError?: boolean;
    readonly content?: unknown;
    readonly structuredContent?: { principal: { subject: string }; user: { id: string; displayName: string } };
}

/** The tool result from a single-message reply, sent as JSON or as one SSE event. */
function toolResult(text: string): WhoamiResult {
    const payload = text.trimStart().startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "");

    return (JSON.parse(payload) as { result: WhoamiResult }).result;
}

describe("whoami's display name", () => {
    test("comes from the stored user record, never from profile claims in the token", async () => {
        const stored = "Stored display name";
        const authentication = await authenticationFixture({ lookupDisplayName: async () => stored });
        const server = await startHost({ mountAuthentication: authentication.mount });

        try {
            const token = await authentication.token({
                extra: { name: "Claimed name", nickname: "claimed-nickname", preferred_username: "claimed-username", displayName: "Claimed" },
            });
            const { client } = await connect(server, token);

            const result = await client.callTool({ name: "whoami", arguments: {} });

            assert.equal((result.structuredContent as { user: { displayName: string } }).user.displayName, stored);
            assert.doesNotMatch(JSON.stringify(result), /[Cc]laimed/);
        } finally {
            await server.close();
        }
    });
});

/**
 * The safe public tool error for `definition`, correlated with the HTTP
 * exchange that carried the call: the same request id as its X-Request-Id.
 */
function assertSafeToolError(
    result: { isError?: unknown; content?: unknown; structuredContent?: unknown },
    definition: { code: string; message: string; retryable: boolean },
    response: RecordedResponse | undefined,
): void {
    const requestId = response?.headers.get("x-request-id");

    assert.match(requestId ?? "", UUID_PATTERN);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{
        type: "text",
        text: JSON.stringify({ code: definition.code, message: definition.message, retryable: definition.retryable, requestId }),
    }]);
}

describe("the in-call scope check inside real xmcp tools", () => {
    test("without the host's 403 gate, a caller lacking workout:read still cannot run a tool", async () => {
        const authentication = await authenticationFixture();
        const server = await startHost({ mountAuthentication: authentication.mount, mcpHandler: ungatedAdapter() });

        try {
            for (const scope of ["workout:write", "openid unknown:scope", "WORKOUT:READ workout:Read workout:read:all workout:*"]) {
                const { client, responses } = await connect(server, await authentication.token({ scope }));

                for (const tool of ["server_status", "whoami"]) {
                    const result = await client.callTool({ name: tool, arguments: {} });

                    // As on the hand-built server, the in-call refusal is an
                    // application tool failure: INTERNAL_ERROR with the request id.
                    assertSafeToolError(result, ErrorDefinitions.INTERNAL_ERROR, responses.at(-1));
                }
            }

            assert.deepEqual(authentication.displayNameLookups, []);
        } finally {
            await server.close();
        }
    });

    test("without host authentication, tools fail closed instead of running as an unknown caller", async () => {
        const server = await startHost();

        try {
            const { client, responses } = await connect(server);

            assert.equal((await client.listTools()).tools.length, 2);

            for (const tool of ["server_status", "whoami"]) {
                const result = await client.callTool({ name: tool, arguments: {} });

                assertSafeToolError(result, ErrorDefinitions.INTERNAL_ERROR, responses.at(-1));
            }
        } finally {
            await server.close();
        }
    });
});

describe("whoami display-name failures", () => {
    const failures = [
        [
            "an unavailable database",
            new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", {
                cause: new Error("connection-secret-sentinel postgresql://user@db/workout"),
            }),
            ErrorDefinitions.DEPENDENCY_UNAVAILABLE,
        ],
        [
            "a missing user record",
            new Error("Resolved local user record is unavailable. user-id-sentinel"),
            ErrorDefinitions.INTERNAL_ERROR,
        ],
    ] as const;

    for (const [name, failure, definition] of failures) {
        test(`${name} returns the safe ${definition.code} tool error with the request id and no identifiers`, async () => {
            const authentication = await authenticationFixture({
                lookupDisplayName: async () => {
                    throw failure;
                },
            });
            const server = await startHost({ mountAuthentication: authentication.mount });
            const subject = "fixture|failure-subject-sentinel";

            try {
                const { client, responses } = await connect(server, await authentication.token({ sub: subject }));

                const result = await client.callTool({ name: "whoami", arguments: {} });

                assertSafeToolError(result, definition, responses.at(-1));
                assert.doesNotMatch(JSON.stringify(result), /sentinel|postgresql|fixture\||issuer\.example/);
            } finally {
                await server.close();
            }
        });
    }
});

describe("a tampered or stale scope manifest at startup", () => {
    const directories: string[] = [];

    after(async () => {
        for (const directory of directories) {
            await rm(directory, { recursive: true, force: true });
        }
    });

    type Manifest = { tools: { file: string; name: string; requiredScope: string }[] };

    /** A copy of the real `.xmcp` build whose manifest `edit` rewrites; returns the adapter path. */
    async function buildWithManifest(edit: (manifest: Manifest) => void): Promise<string> {
        const root = await mkdtemp(join(tmpdir(), "workout-xmcp-manifest-"));

        directories.push(root);
        await cp(new URL("../../.xmcp", import.meta.url), join(root, ".xmcp"), { recursive: true });

        const path = join(root, ".xmcp/tool-scopes.json");
        const manifest = JSON.parse(await readFile(path, "utf8")) as Manifest;

        edit(manifest);
        await writeFile(path, JSON.stringify(manifest));

        return join(root, ".xmcp/adapter/index.js");
    }

    function whoamiEntry(manifest: Manifest) {
        const entry = manifest.tools.find(tool => tool.name === "whoami");

        assert.ok(entry);

        return entry;
    }

    test("raising a tool's scope in the manifest only refuses more: no caller runs whoami without workout:read", async () => {
        const adapter = await buildWithManifest(manifest => {
            whoamiEntry(manifest).requiredScope = "workout:write";
        });
        const authentication = await authenticationFixture();
        const server = await startHost({ mountAuthentication: authentication.mount, mcpHandler: loadXmcpHandler(adapter) });

        try {
            const writer = await post(server.url, await authentication.token({ scope: "workout:write" }), JSON.stringify(toolCall("whoami")));

            assert.equal(writer.status, 200);
            assert.equal(toolResult(writer.text).isError, true, "the in-call check still requires workout:read");
            assert.deepEqual(authentication.displayNameLookups, []);
        } finally {
            await server.close();
        }
    });

    test("removing a registered tool's entry stops startup", async () => {
        const adapter = await buildWithManifest(manifest => {
            manifest.tools = manifest.tools.filter(tool => tool.name !== "whoami");
        });

        assert.throws(() => loadXmcpHandler(adapter), (error: unknown) => {
            assert.ok(error instanceof ToolScopeDeclarationError);

            return true;
        });
    });

    test("lowering a tool's scope to an unsupported value stops startup", async () => {
        const adapter = await buildWithManifest(manifest => {
            whoamiEntry(manifest).requiredScope = "WORKOUT:READ";
        });

        assert.throws(() => loadXmcpHandler(adapter), ToolScopeDeclarationError);
    });

    test("a manifest naming a tool differently from its registered metadata stops startup", {
        todo: "WOR-26 defect: startup checks manifest files against the import map but not names, so a stale or "
            + "edited name loads and the tool loses its HTTP 403 (only the in-call check refuses it)",
    }, async () => {
        const adapter = await buildWithManifest(manifest => {
            whoamiEntry(manifest).name = "whoami_renamed";
        });

        assert.throws(() => loadXmcpHandler(adapter), ToolScopeDeclarationError);
    });
});

describe("diagnostics privacy across scope decisions", () => {
    test("403 refusals, successful calls, in-call refusals and lookup failures log no token, subject, user id or cause", async () => {
        const lines: string[] = [];
        const logger = createLogger("debug", new Writable({
            write(chunk, _encoding, callback) {
                lines.push(String(chunk));
                callback();
            },
        }));
        const subjects: string[] = [];
        const tokens: string[] = [];
        const userIds: string[] = [];
        const cause = "lookup-cause-sentinel postgresql://user@db/workout";

        for (const [lookupFails, gated] of [[false, true], [true, true], [false, false]] as const) {
            const authentication = await authenticationFixture(lookupFails
                ? { lookupDisplayName: async () => { throw new Error(cause); } }
                : {});
            const server = await startServer({ host: "127.0.0.1", port: 0 }, {
                logger,
                closeResources: async () => {},
                mountAuthentication: authentication.mount,
                ...(gated ? {} : { mcpHandler: ungatedAdapter() }),
            });

            try {
                for (const scope of ["workout:read", "workout:write"]) {
                    const subject = `fixture|log-${scope}-${lookupFails}-${gated}`;
                    const token = await authentication.token({ sub: subject, scope });

                    subjects.push(subject);
                    tokens.push(token);
                    await post(server.url, token, JSON.stringify(toolCall("whoami")));
                }
            } finally {
                await server.close();
            }

            userIds.push(...authentication.displayNameLookups);
        }

        const output = lines.join("");

        assert.ok(lines.length > 0, "the logger was in use");

        for (const secret of [...subjects, ...tokens, ...userIds, "lookup-cause-sentinel", "postgresql://"]) {
            assert.ok(!output.includes(secret), `logs must not contain ${secret.slice(0, 12)}...`);
        }
    });
});
