import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Writable } from "node:stream";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Authentication } from "../../src/authentication/requests.js";
import { jwtAccessTokenVerifier } from "../../src/authentication/tokens.js";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { ApplicationError } from "../../src/diagnostics/errors.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { findDisplayName } from "../../src/identity/users.js";
import { createApplication } from "../../src/server/application.js";

const configuration = { issuer: "https://issuer.example/", resource: "https://api.example" };

const grants: Record<string, string[]> = {
    reader: ["workout:read"],
    both: ["workout:write", "workout:read"],
    writer: ["workout:write"],
};

/** Database-free authentication: each token names its subject and grants; users are keyed by subject. */
function fixtureAuthentication(lookupDisplayName: Authentication["lookupDisplayName"]): Authentication {
    return {
        configuration,
        verify: async token => ({ issuer: configuration.issuer, subject: `subject-${token}`, scopes: grants[token] ?? [] }),
        resolveUser: async identity => ({ id: `user-for-${identity.subject}` }),
        lookupDisplayName,
        close: async () => {},
    };
}

async function listen(authentication: Authentication, destination?: Writable) {
    const logger = destination ? createLogger("info", destination) : createLogger("silent");
    const application = createApplication({ authentication, logger });
    const listener = createServer(application.app);
    await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address !== "string");

    return {
        url: new URL(`http://127.0.0.1:${address.port}/mcp`),
        async close() {
            await application.close();
            listener.closeAllConnections();
            await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        },
    };
}

async function connect(url: URL, token: string) {
    const client = new Client({ name: "whoami-verification", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
}

test("whoami returns each caller's own principal, local user, display name, and scopes", async () => {
    const lookups: string[] = [];
    const server = await listen(fixtureAuthentication(async userId => {
        lookups.push(userId);
        return `Name of ${userId}`;
    }));

    try {
        for (const token of ["reader", "both"]) {
            const client = await connect(server.url, token);
            try {
                const result = await client.callTool({ name: "whoami", arguments: {} });

                const expected = {
                    principal: { issuer: configuration.issuer, subject: `subject-${token}` },
                    user: { id: `user-for-subject-${token}`, displayName: `Name of user-for-subject-${token}` },
                    scopes: grants[token],
                };
                assert.equal(result.isError, undefined);
                assert.deepEqual(result.structuredContent, expected);
                assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
            } finally {
                await client.close();
            }
        }
        assert.deepEqual(lookups, ["user-for-subject-reader", "user-for-subject-both"]);
    } finally {
        await server.close();
    }
});

test("whoami arguments cannot select or alter the identity", async () => {
    const lookups: string[] = [];
    const server = await listen(fixtureAuthentication(async userId => {
        lookups.push(userId);
        return "Reader";
    }));
    const client = await connect(server.url, "reader");

    try {
        const forgedArguments = [
            { userId: "forged-owner" },
            { subject: "forged-subject", issuer: "https://forged.example/" },
            { scopes: ["workout:write"] },
        ];
        for (const args of forgedArguments) {
            const result = await client.callTool({ name: "whoami", arguments: args });
            assert.equal(result.isError, true);
            assert.doesNotMatch(JSON.stringify(result), /forged/);
        }
        assert.deepEqual(lookups, []);

        const result = await client.callTool({ name: "whoami", arguments: {} });
        assert.deepEqual(result.structuredContent, {
            principal: { issuer: configuration.issuer, subject: "subject-reader" },
            user: { id: "user-for-subject-reader", displayName: "Reader" },
            scopes: ["workout:read"],
        });
    } finally {
        await client.close();
        await server.close();
    }
});

test("whoami without workout:read is refused with HTTP 403 before execution", async () => {
    let lookups = 0;
    const server = await listen(fixtureAuthentication(async () => {
        lookups++;
        return "Writer";
    }));
    const call = {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "whoami", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    };

    try {
        const response = await fetch(server.url, {
            method: "POST",
            headers: {
                authorization: "Bearer writer", "content-type": "application/json", accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "whoami",
            },
            body: JSON.stringify(call),
        });

        assert.equal(response.status, 403);
        assert.equal(
            response.headers.get("www-authenticate"),
            'Bearer error="insufficient_scope", scope="workout:read", resource_metadata="https://api.example/.well-known/oauth-protected-resource"',
        );
        assert.deepEqual(await response.json(), { error: "insufficient_scope", scope: "workout:read" });
        assert.equal(lookups, 0);
    } finally {
        await server.close();
    }
});

test("whoami display-name lookup failures return safe errors without identifiers", async () => {
    const failures = [
        {
            code: "DEPENDENCY_UNAVAILABLE",
            error: () => new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", { cause: new Error("postgresql://database-secret-sentinel") }),
        },
        { code: "INTERNAL_ERROR", error: () => new Error("lookup-secret-sentinel") },
    ];

    for (const failure of failures) {
        let logs = "";
        const destination = new Writable({ write(chunk, _encoding, callback) { logs += chunk; callback(); } });
        const server = await listen(fixtureAuthentication(async () => {
            throw failure.error();
        }), destination);
        const client = await connect(server.url, "reader");

        try {
            const result = await client.callTool({ name: "whoami", arguments: {} });

            assert.equal(result.isError, true);
            assert.equal(result.structuredContent, undefined);
            const text = JSON.stringify(result);
            assert.match(text, new RegExp(failure.code));
            assert.doesNotMatch(text, /secret-sentinel|subject-reader|user-for-|issuer\.example|Error:/);
        } finally {
            await client.close();
            await server.close();
        }
        assert.match(logs, new RegExp(`"errorCode":"${failure.code}"`));
        assert.doesNotMatch(logs, /secret-sentinel|subject-reader|user-for-/);
    }
});

test("findDisplayName reads by user id and maps failures without identifiers", async () => {
    const userId = "00000000-0000-4000-8000-0000000000aa";
    const queries: unknown[] = [];
    const clientReturning = (lookup: () => Promise<{ displayName: string } | null>) => ({
        user: {
            findUnique: async (query: unknown) => {
                queries.push(query);
                return lookup();
            },
        },
    }) as unknown as PrismaClient;

    assert.equal(await findDisplayName(clientReturning(async () => ({ displayName: "Stored name" })), userId), "Stored name");
    assert.deepEqual(queries, [{ where: { id: userId }, select: { displayName: true } }]);

    await assert.rejects(
        findDisplayName(clientReturning(async () => { throw new Error(`connection-secret-sentinel ${userId}`); }), userId),
        error => error instanceof ApplicationError
            && error.definition === ErrorDefinitions.DEPENDENCY_UNAVAILABLE
            && error.component === "database"
            && !error.message.includes(userId),
    );

    await assert.rejects(
        findDisplayName(clientReturning(async () => null), userId),
        error => error instanceof Error && !(error instanceof ApplicationError) && !error.message.includes(userId),
    );
});

/** Stub only the Prisma query surface findDisplayName uses, so failures flow through the real mapping. */
function stubUserClient(findUnique: () => Promise<{ displayName: string } | null>) {
    return { user: { findUnique } } as unknown as PrismaClient;
}

test("whoami lists a strict no-argument read-only contract with the exact output shape", async () => {
    const server = await listen(fixtureAuthentication(async () => "Reader"));
    const client = await connect(server.url, "reader");

    try {
        const { tools } = await client.listTools();
        const whoami = tools.find(tool => tool.name === "whoami");

        assert.ok(whoami);
        assert.deepEqual(whoami.inputSchema, {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object", properties: {}, additionalProperties: false,
        });
        assert.deepEqual(whoami.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        assert.match(whoami.description ?? "", /^Requires workout:read\./);
        assert.deepEqual(whoami.outputSchema?.required, ["principal", "user", "scopes"]);
        assert.equal(whoami.outputSchema?.additionalProperties, false);
    } finally {
        await client.close();
        await server.close();
    }
});

test("whoami reports only the verified principal and stored display name, never other token claims", async () => {
    const issuerKeys = await generateKeyPair("RS256");
    const verify = jwtAccessTokenVerifier(configuration, createLocalJWKSet({ keys: [{ ...await exportJWK(issuerKeys.publicKey), kid: "fixture" }] }));
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
        iss: configuration.issuer, sub: "auth0|claims-subject", aud: configuration.resource, exp: now + 60,
        scope: "openid workout:read profile workout:read",
        name: "Token Name Sentinel", email: "claims-sentinel@example.com", nickname: "nickname-sentinel", azp: "client-sentinel",
    }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).sign(issuerKeys.privateKey);
    const lookups: string[] = [];
    let logs = "";
    const destination = new Writable({ write(chunk, _encoding, callback) { logs += chunk; callback(); } });
    const server = await listen({
        configuration, verify,
        resolveUser: async identity => ({ id: `local-${identity.subject}` }),
        lookupDisplayName: async userId => {
            lookups.push(userId);
            return "Stored Display Name";
        },
        close: async () => {},
    }, destination);
    const client = await connect(server.url, token);

    try {
        const result = await client.callTool({ name: "whoami", arguments: {} });

        const expected = {
            principal: { issuer: configuration.issuer, subject: "auth0|claims-subject" },
            user: { id: "local-auth0|claims-subject", displayName: "Stored Display Name" },
            scopes: ["openid", "workout:read", "profile"],
        };
        assert.deepEqual(result.structuredContent, expected);
        assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
        assert.doesNotMatch(JSON.stringify(result), /sentinel|Token Name/);
        assert.deepEqual(lookups, ["local-auth0|claims-subject"]);
    } finally {
        await client.close();
        await server.close();
    }
    assert.doesNotMatch(logs, /sentinel|auth0\|claims-subject|Stored Display Name|Bearer/);
});

test("whoami ignores extra properties a verifier attaches to the verified identity", async () => {
    const server = await listen({
        configuration,
        // A verifier result carrying more than the contract must not widen the request context.
        verify: async () => Object.assign(
            { issuer: configuration.issuer, subject: "verified-subject", scopes: ["workout:read"] },
            { name: "claim-name-sentinel", email: "claim-email-sentinel", token: "raw-token-sentinel" },
        ),
        resolveUser: async () => ({ id: "local-user" }),
        lookupDisplayName: async () => "Stored name",
        close: async () => {},
    });
    const client = await connect(server.url, "reader");

    try {
        const result = await client.callTool({ name: "whoami", arguments: {} });

        assert.deepEqual(result.structuredContent, {
            principal: { issuer: configuration.issuer, subject: "verified-subject" },
            user: { id: "local-user", displayName: "Stored name" },
            scopes: ["workout:read"],
        });
        assert.doesNotMatch(JSON.stringify(result), /sentinel/);
    } finally {
        await client.close();
        await server.close();
    }
});

test("concurrent whoami calls each receive their own identity when lookups interleave", async () => {
    const releases: (() => void)[] = [];
    const server = await listen(fixtureAuthentication(userId => new Promise(resolve => {
        releases.push(() => resolve(`Name of ${userId}`));
        if (releases.length === 2) {
            // Resolve in reverse arrival order so each response finishes after the other started.
            releases.reverse().forEach(release => release());
        }
    })));
    const clients = await Promise.all(["reader", "both"].map(token => connect(server.url, token)));

    try {
        const results = await Promise.all(clients.map(client => client.callTool({ name: "whoami", arguments: {} })));

        assert.deepEqual(results.map(result => result.structuredContent), [
            {
                principal: { issuer: configuration.issuer, subject: "subject-reader" },
                user: { id: "user-for-subject-reader", displayName: "Name of user-for-subject-reader" },
                scopes: ["workout:read"],
            },
            {
                principal: { issuer: configuration.issuer, subject: "subject-both" },
                user: { id: "user-for-subject-both", displayName: "Name of user-for-subject-both" },
                scopes: ["workout:write", "workout:read"],
            },
        ]);
    } finally {
        await Promise.all(clients.map(client => client.close()));
        await server.close();
    }
});

test("whoami without a bearer token is rejected with 401 before any lookup", async () => {
    let lookups = 0;
    const server = await listen(fixtureAuthentication(async () => {
        lookups++;
        return "Unreachable";
    }));

    try {
        const response = await fetch(server.url, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
        });

        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: "invalid_token" });
        assert.equal(lookups, 0);
    } finally {
        await server.close();
    }
});

test("whoami maps real findDisplayName failures to safe errors without identifiers", async () => {
    const userId = "00000000-0000-4000-8000-0000000000bb";
    const failures = [
        {
            scenario: "query failure",
            code: "DEPENDENCY_UNAVAILABLE", component: "database", retryable: true,
            client: stubUserClient(async () => { throw new Error(`postgresql://user:password-sentinel@db/${userId}`); }),
        },
        {
            scenario: "missing user record",
            code: "INTERNAL_ERROR", component: "application", retryable: false,
            client: stubUserClient(async () => null),
        },
    ];

    for (const failure of failures) {
        let logs = "";
        const destination = new Writable({ write(chunk, _encoding, callback) { logs += chunk; callback(); } });
        const server = await listen({
            configuration,
            verify: async () => ({ issuer: configuration.issuer, subject: "subject-sentinel", scopes: ["workout:read"] }),
            resolveUser: async () => ({ id: userId }),
            lookupDisplayName: id => findDisplayName(failure.client, id),
            close: async () => {},
        }, destination);
        const client = await connect(server.url, "reader");

        try {
            const result = await client.callTool({ name: "whoami", arguments: {} });

            assert.equal(result.isError, true, failure.scenario);
            assert.equal(result.structuredContent, undefined, failure.scenario);
            assert.ok(Array.isArray(result.content) && result.content.length === 1);
            const body: unknown = JSON.parse((result.content[0] as { text: string }).text);
            assert.deepEqual(Object.keys(body as object).sort(), ["code", "message", "requestId", "retryable"]);
            assert.equal((body as { code: string }).code, failure.code, failure.scenario);
            assert.equal((body as { retryable: boolean }).retryable, failure.retryable, failure.scenario);
            assert.doesNotMatch(JSON.stringify(result), new RegExp(`sentinel|${userId}|issuer\\.example|postgresql`), failure.scenario);
        } finally {
            await client.close();
            await server.close();
        }
        assert.match(logs, new RegExp(`"component":"${failure.component}"[^\\n]*"errorCode":"${failure.code}"|"errorCode":"${failure.code}"[^\\n]*"component":"${failure.component}"`), failure.scenario);
        assert.doesNotMatch(logs, new RegExp(`sentinel|${userId}|postgresql`), failure.scenario);
    }
});
