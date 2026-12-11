import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { callRaw, connectClient, parseBearerChallenge, PROTOCOL_VERSION, UUID_PATTERN, type ParityClient } from "./support/client.js";
import { parity, requiresDatabase } from "./support/config.js";
import { startOfflineIssuer, type OfflineIssuer } from "./support/issuer.js";
import { startTarget, type Target } from "./support/target.js";

const LEAK_PATTERN = /node_modules|\/Users\/|\/home\/|\bat [\w.<>]+ \(|Error:|postgres(?:ql)?:\/\/|DATABASE_URL/;

describe("MCP tools over an authenticated session", () => {
    let issuer: OfflineIssuer;
    let target: Target;
    const clients: ParityClient[] = [];
    before(async () => { issuer = await startOfflineIssuer(); target = await startTarget(issuer); });
    after(async () => {
        for (const client of clients) await client.close().catch(() => {});
        await target?.stop();
        await issuer?.close();
    });

    /** Connect the official client with a token for `subject` granting `scope`. */
    async function connectAs(options: { subject?: string; scope?: string } = {}) {
        const token = await issuer.stubAccessToken({ ...(options.subject ? { sub: options.subject } : {}), scope: options.scope ?? "workout:read" });
        const connected = await connectClient(target, token);
        clients.push(connected);
        return connected;
    }

    test(`the official client negotiates the modern ${PROTOCOL_VERSION} protocol without a session`, { skip: requiresDatabase }, async () => {
        const { client, responses } = await connectAs();

        await client.listTools();

        assert.equal(client.getNegotiatedProtocolVersion(), PROTOCOL_VERSION);
        assert.equal(client.getProtocolEra(), "modern");
        assert.ok(responses.length > 0);
        for (const response of responses) {
            assert.equal(response.headers.get("mcp-session-id"), null, "modern stateless responses carry no session id");
        }
    });

    test("tools/list publishes exactly the read-only server_status and whoami tools", { skip: requiresDatabase }, async () => {
        const { client } = await connectAs();

        const { tools } = await client.listTools();

        assert.deepEqual(tools.map(tool => tool.name).sort(), ["server_status", "whoami"]);
        for (const tool of tools) {
            assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is read-only`);
            assert.equal(tool.inputSchema.type, "object");
            assert.deepEqual(tool.inputSchema.required ?? [], [], `${tool.name} takes no required arguments`);
        }
    });

    test("server_status reports the service and version as structured and text content", { skip: requiresDatabase }, async () => {
        const { client } = await connectAs();

        const result = await client.callTool({ name: "server_status", arguments: {} });

        const expected = { status: "ok", service: "workout-mcp", version: parity.expectedVersion };
        assert.equal(result.isError ?? false, false);
        assert.deepEqual(result.structuredContent, expected);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
    });

    test("whoami returns the verified principal, the resolved local user, and every granted scope", { skip: requiresDatabase }, async () => {
        const subject = `parity|whoami-${Date.now()}`;
        const { client } = await connectAs({ subject, scope: "openid workout:read profile" });

        const result = await client.callTool({ name: "whoami", arguments: {} });

        assert.equal(result.isError ?? false, false);
        const content = result.structuredContent as { principal: unknown; user: { id: string; displayName: string }; scopes: string[] };
        assert.deepEqual(content.principal, { issuer: issuer.issuer, subject });
        assert.match(content.user.id, UUID_PATTERN);
        assert.equal(content.user.displayName, "Workout user", "a first-time identity gets the neutral initial display name");
        assert.deepEqual([...content.scopes].sort(), ["openid", "profile", "workout:read"]);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    });

    test("whoami resolves the same local user for a returning subject and a different one for another subject", { skip: requiresDatabase }, async () => {
        const subject = `parity|returning-${Date.now()}`;
        const userIdOf = async (who: string) => {
            const { client } = await connectAs({ subject: who });
            const result = await client.callTool({ name: "whoami", arguments: {} });
            return (result.structuredContent as { user: { id: string } }).user.id;
        };

        const first = await userIdOf(subject);
        const returning = await userIdOf(subject);
        const other = await userIdOf(`${subject}-other`);

        assert.equal(returning, first);
        assert.notEqual(other, first);
    });

    test("whoami rejects caller-supplied identity arguments without echoing them", { skip: requiresDatabase }, async () => {
        const { client } = await connectAs();
        const sentinel = "argument-identity-sentinel";

        const result = await client.callTool({ name: "whoami", arguments: { userId: sentinel } });

        assert.equal(result.isError, true);
        assert.ok(!JSON.stringify(result).includes(sentinel));
        assert.doesNotMatch(JSON.stringify(result), LEAK_PATTERN);
    });

    test("server_status rejects unexpected arguments as a tool error without leaking internals", { skip: requiresDatabase }, async () => {
        const { client } = await connectAs();
        const sentinel = "argument-secret-sentinel";

        const result = await client.callTool({ name: "server_status", arguments: { extra: sentinel } });

        assert.equal(result.isError, true);
        assert.ok(!JSON.stringify(result).includes(sentinel));
        assert.doesNotMatch(JSON.stringify(result), LEAK_PATTERN);
    });

    for (const [scope, tool] of [["workout:write", "server_status"], ["workout:write", "whoami"], ["openid", "whoami"]] as const) {
        test(`a token granting only ${scope} gets 403 insufficient_scope for ${tool}`, { skip: requiresDatabase }, async () => {
            const { client, responses } = await connectAs({ scope });

            await assert.rejects(() => client.callTool({ name: tool, arguments: {} }));

            const denial = responses.at(-1);
            assert.equal(denial?.status, 403);
            const challenge = parseBearerChallenge(denial?.headers.get("www-authenticate"));
            assert.equal(challenge?.scheme.toLowerCase(), "bearer");
            assert.equal(challenge?.params.error, "insufficient_scope");
            assert.deepEqual(challenge?.params.scope?.split(" "), ["workout:read"]);
            assert.equal(challenge?.params.resource_metadata, new URL("/.well-known/oauth-protected-resource", issuer.audience).href);
        });
    }

    test("calling an unknown tool fails as a JSON-RPC invalid-params protocol error, not a result", { skip: requiresDatabase }, async () => {
        const { client, responses } = await connectAs();

        await assert.rejects(() => client.callTool({ name: "parity_unknown_tool", arguments: {} }), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal((error as { code?: unknown }).code, -32602);
            assert.doesNotMatch(error.message, LEAK_PATTERN);
            return true;
        });
        assert.equal(responses.at(-1)?.status, 200, "the protocol error travels over a successful HTTP exchange");
    });

    test("every authenticated response carries a distinct server-owned request id", { skip: requiresDatabase }, async () => {
        const { client, responses } = await connectAs();

        await client.callTool({ name: "server_status", arguments: {} });
        await client.callTool({ name: "server_status", arguments: {} });

        const ids = responses.map(response => response.headers.get("x-request-id"));
        assert.ok(ids.length >= 2);
        for (const id of ids) assert.match(id ?? "", UUID_PATTERN);
        assert.equal(new Set(ids).size, ids.length);
    });

    test("an authenticated JSON body that is not JSON-RPC is rejected with a JSON-RPC 400", { skip: requiresDatabase }, async () => {
        const response = await callRaw(target, { body: {}, token: await issuer.stubAccessToken(), headers: { "x-request-id": "caller-supplied" } });

        assert.equal(response.status, 400);
        assert.equal((response.json as { jsonrpc?: string }).jsonrpc, "2.0");
        assert.match(response.headers["x-request-id"] ?? "", UUID_PATTERN);
        assert.doesNotMatch(response.text, LEAK_PATTERN);
    });
});

describe("malformed requests", () => {
    let issuer: OfflineIssuer;
    let target: Target;
    before(async () => { issuer = await startOfflineIssuer(); target = await startTarget(issuer); });
    after(async () => { await target?.stop(); await issuer?.close(); });

    for (const [description, token] of [["without credentials", undefined], ["with a bearer value", "not-a-jwt"]] as const) {
        test(`an unparseable JSON body ${description} gets a JSON-RPC parse error with a request id`, async () => {
            const response = await callRaw(target, { body: "{", ...(token ? { token } : {}) });

            assert.equal(response.status, 400);
            assert.deepEqual(response.json, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
            assert.match(response.headers["x-request-id"] ?? "", UUID_PATTERN);
        });
    }
});
