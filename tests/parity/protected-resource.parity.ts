import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { callRaw } from "./support/client.js";
import { startOfflineIssuer, type OfflineIssuer } from "./support/issuer.js";
import { startTarget, type Target } from "./support/target.js";

describe("protected-resource metadata", () => {
    let issuer: OfflineIssuer;
    let target: Target;
    before(async () => { issuer = await startOfflineIssuer(); target = await startTarget(issuer); });
    after(async () => { await target?.stop(); await issuer?.close(); });

    test("is public and describes the configured resource, issuer, and application scopes", async () => {
        const response = await callRaw(target, { path: "/.well-known/oauth-protected-resource" });

        assert.equal(response.status, 200);
        assert.match(response.headers["content-type"] ?? "", /^application\/json/);
        assert.deepEqual(response.json, {
            resource: issuer.audience,
            authorization_servers: [issuer.issuer],
            bearer_methods_supported: ["header"],
            scopes_supported: ["workout:read", "workout:write"],
        });
    });

    test("does not require or consult a bearer token", async () => {
        const response = await callRaw(target, { path: "/.well-known/oauth-protected-resource", token: "not-a-valid-token" });

        assert.equal(response.status, 200);
        assert.equal((response.json as { resource?: string }).resource, issuer.audience);
    });
});
