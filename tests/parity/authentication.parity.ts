import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { callRaw, parseBearerChallenge, stubJsonRpcRequest, UUID_PATTERN, type RawResponse } from "./support/client.js";
import { startOfflineIssuer, type OfflineIssuer } from "./support/issuer.js";
import { startTarget, stubUnreachableDatabaseUrl, getFreeLoopbackPort, type Target } from "./support/target.js";

const listTools = stubJsonRpcRequest("tools/list");
const LEAK_PATTERN = /node_modules|\/Users\/|\/home\/|\bat [\w.<>]+ \(|Error:|postgres(?:ql)?:\/\/|DATABASE_URL/;

function expectResourceMetadataChallenge(response: RawResponse, audience: string, error: "invalid_token" | undefined) {
    assert.equal(response.status, 401);
    const challenge = parseBearerChallenge(response.headers["www-authenticate"]);
    assert.ok(challenge, "401 responses carry a WWW-Authenticate challenge");
    assert.equal(challenge.scheme.toLowerCase(), "bearer");
    assert.equal(challenge.params.resource_metadata, new URL("/.well-known/oauth-protected-resource", audience).href);
    assert.equal(challenge.params.error, error);
}

describe("bearer authentication challenges", () => {
    let issuer: OfflineIssuer;
    let target: Target;
    const issuedTokens: string[] = [];
    before(async () => { issuer = await startOfflineIssuer(); target = await startTarget(issuer); });
    after(async () => { await target?.stop(); await issuer?.close(); });

    test("a request without credentials gets a resource-metadata challenge without an error code", async () => {
        const response = await callRaw(target, { body: listTools });

        expectResourceMetadataChallenge(response, issuer.audience, undefined);
    });

    const rejectedTokens: [string, (issuer: OfflineIssuer) => Promise<string>][] = [
        ["a malformed bearer value", async () => "not-a-jwt"],
        ["a token signed by an unpublished key", issuer => issuer.stubForeignlySignedToken()],
        ["an expired token", issuer => issuer.stubAccessToken({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 600 })],
        ["a token from another issuer", issuer => issuer.stubAccessToken({ iss: "https://other-issuer.parity.example/" })],
        ["a token for another audience", issuer => issuer.stubAccessToken({ aud: "https://other-api.parity.example" })],
        ["a token without an expiry", issuer => issuer.stubAccessToken({ exp: undefined })],
        ["a token with an empty subject", issuer => issuer.stubAccessToken({ sub: "" })],
        ["a token that is not yet valid", issuer => issuer.stubAccessToken({ nbf: Math.floor(Date.now() / 1000) + 600 })],
    ];
    for (const [description, stubToken] of rejectedTokens) {
        test(`${description} is rejected with 401 invalid_token`, async () => {
            const token = await stubToken(issuer);
            issuedTokens.push(token);

            const response = await callRaw(target, { body: listTools, token });

            expectResourceMetadataChallenge(response, issuer.audience, "invalid_token");
            assert.ok(!response.text.includes(token), "the response does not echo the token");
        });
    }

    test("a non-Bearer authorization scheme is rejected as invalid_token", async () => {
        const response = await callRaw(target, { body: listTools, headers: { authorization: "Basic cGFyaXR5OnNlY3JldA==" } });

        expectResourceMetadataChallenge(response, issuer.audience, "invalid_token");
    });

    test("rejection challenges also apply to GET on the MCP endpoint", async () => {
        const response = await callRaw(target, { method: "GET" });

        expectResourceMetadataChallenge(response, issuer.audience, undefined);
    });

    test("the target verified tokens against the offline issuer's discovery and JWKS", () => {
        const requests = issuer.requests();

        assert.ok(requests.discovery >= 1, "discovery was fetched from the configured issuer");
        assert.ok(requests.jwks >= 1, "JWKS was fetched from the discovered jwks_uri");
    });

    test("rejected requests get a fresh server-owned request id, replacing a supplied one", async () => {
        const supplied = "caller-supplied-request-id";

        const first = await callRaw(target, { body: listTools, headers: { "x-request-id": supplied } });
        const second = await callRaw(target, { body: listTools });

        assert.match(first.headers["x-request-id"] ?? "", UUID_PATTERN);
        assert.match(second.headers["x-request-id"] ?? "", UUID_PATTERN);
        assert.notEqual(first.headers["x-request-id"], second.headers["x-request-id"]);
    });

    test("tokens never appear in the target's diagnostics", () => {
        const output = target.output();

        for (const token of issuedTokens) assert.ok(!output.includes(token), "diagnostic output omits bearer tokens");
    });
});

describe("dependency failures after a valid token", () => {
    let issuer: OfflineIssuer;
    before(async () => { issuer = await startOfflineIssuer(); });
    after(async () => { await issuer?.close(); });

    test("an unavailable user database returns a structured 500 with the request id, not invalid_token", async () => {
        const target = await startTarget(issuer, { databaseUrl: stubUnreachableDatabaseUrl(await getFreeLoopbackPort()) });
        try {
            const response = await callRaw(target, { body: listTools, token: await issuer.stubAccessToken() });

            assert.equal(response.status, 500);
            assert.equal(response.headers["www-authenticate"], undefined);
            const requestId = response.headers["x-request-id"];
            assert.match(requestId ?? "", UUID_PATTERN);
            assert.deepEqual(response.json, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32603, message: "Internal server error", data: { code: "INTERNAL_ERROR", requestId } },
            });
            assert.doesNotMatch(response.text, LEAK_PATTERN);
        } finally { await target.stop(); }
    });

    test("an unreachable issuer returns a generic 500 rather than invalid_token", async () => {
        const unreachable = await startOfflineIssuer();
        const target = await startTarget(unreachable);
        try {
            const token = await unreachable.stubAccessToken();
            await unreachable.close();

            const response = await callRaw(target, { body: listTools, token });

            assert.equal(response.status, 500);
            assert.equal(response.headers["www-authenticate"], undefined);
            assert.match(response.headers["x-request-id"] ?? "", UUID_PATTERN);
            assert.doesNotMatch(response.text, LEAK_PATTERN);
        } finally { await target.stop(); }
    });
});
