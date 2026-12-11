import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { Writable } from "node:stream";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Request } from "express";
import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { authenticatedRequest } from "../../src/authentication/context.js";
import { mountAuthentication, type Authentication } from "../../src/authentication/requests.js";
import { jwtAccessTokenVerifier, type VerifiedAccessToken } from "../../src/authentication/tokens.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer, type RunningServer } from "../../src/host/listener.js";
import type { McpHandler } from "../../src/host/xmcp-adapter.js";

const configuration = Object.freeze({ issuer: "https://issuer.example/", resource: "https://api.example" });
const metadataUrl = "https://api.example/.well-known/oauth-protected-resource";
const subject = "private-subject-sentinel";

const keys = await generateKeyPair("RS256");
const otherKeys = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256" }] });
const verify = jwtAccessTokenVerifier(configuration, jwks);

function now(): number {
    return Math.floor(Date.now() / 1000);
}

function validClaims(): JWTPayload {
    return {
        iss: configuration.issuer,
        sub: subject,
        aud: configuration.resource,
        exp: now() + 300,
        scope: "workout:read",
        name: "claim-name-sentinel",
        email: "claim-email-sentinel",
    };
}

function sign(claims: JWTPayload, privateKey = keys.privateKey): Promise<string> {
    return new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "fixture" })
        .sign(privateKey);
}

function capturedLogger() {
    let text = "";
    const logger = createLogger("info", new Writable({
        write(chunk, _encoding, callback) {
            text += chunk.toString();
            callback();
        },
    }));

    return { logger, logs: () => text };
}

interface Counters {
    resolutions: VerifiedAccessToken[];
    handled: Request[];
}

interface Fixture {
    readonly server: RunningServer;
    readonly counters: Counters;
    readonly logs: () => string;
}

interface FixtureOptions {
    readonly authentication?: Partial<Authentication>;
    readonly mcpHandler?: McpHandler | "xmcp";
}

async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
    const counters: Counters = { resolutions: [], handled: [] };
    const { logger, logs } = capturedLogger();
    const authentication: Authentication = {
        configuration,
        verify,
        resolveUser: async identity => {
            counters.resolutions.push(identity);

            return { id: "resolved-user-id" };
        },
        lookupDisplayName: async () => "Fixture user",
        ...options.authentication,
    };
    const recordingHandler: McpHandler = async (handledRequest, response) => {
        counters.handled.push(handledRequest);
        response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
    };
    const mcpHandler = options.mcpHandler === "xmcp" ? undefined : options.mcpHandler ?? recordingHandler;
    const server = await startServer({ host: "127.0.0.1", port: 0 }, {
        logger,
        closeResources: async () => {},
        mcpHandler,
        mountAuthentication: mountAuthentication(authentication),
    });

    return { server, counters, logs };
}

interface RawReply {
    readonly status: number;
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: string;
}

interface SendInit {
    readonly method?: string;
    readonly headers?: Record<string, string | string[]>;
    readonly body?: string;
    /** A raw request target sent verbatim, overriding the URL's path. */
    readonly path?: string;
}

// node:http rather than fetch, so tests can send duplicate Authorization
// headers, a foreign Host, and unnormalized request targets.
function send(url: URL, init: SendInit = {}): Promise<RawReply> {
    return new Promise((resolve, reject) => {
        const call = request(url, {
            ...(init.path === undefined ? {} : { path: init.path }),
            method: init.method ?? "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...init.headers,
            },
        }, response => {
            let body = "";

            response.setEncoding("utf8").on("data", chunk => {
                body += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
        });

        call.on("error", reject);

        const method = init.method ?? "POST";

        if (method === "POST") {
            call.end(init.body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
        } else {
            call.end();
        }
    });
}

test("protected-resource metadata is public, unchanged, and consults no token", async () => {
    let verifications = 0;
    const { server } = await startFixture({
        authentication: {
            verify: async token => {
                verifications++;

                return verify(token);
            },
        },
    });

    try {
        const headerSets: Record<string, string>[] = [{}, { authorization: "Bearer not-a-valid-token" }];

        for (const headers of headerSets) {
            const reply = await send(new URL("/.well-known/oauth-protected-resource", server.url), { method: "GET", headers });

            assert.equal(reply.status, 200);
            assert.match(String(reply.headers["content-type"]), /^application\/json/);
            assert.deepEqual(JSON.parse(reply.body), {
                resource: configuration.resource,
                authorization_servers: [configuration.issuer],
                bearer_methods_supported: ["header"],
                scopes_supported: ["workout:read", "workout:write"],
            });
        }

        assert.equal(verifications, 0);

        // The metadata route keeps the host's loopback Host/Origin protection.
        const remote = await send(new URL("/.well-known/oauth-protected-resource", server.url), {
            method: "GET",
            headers: { host: "remote.example" },
        });

        assert.equal(remote.status, 403);
    } finally {
        await server.close();
    }
});

test("invalid credentials get the 401 challenge and never reach user resolution or the handler", async () => {
    const { server, counters, logs } = await startFixture();
    const claims = validClaims();
    const tokens = {
        malformed: "not-a-jwt",
        foreignKey: await sign(claims, otherKeys.privateKey),
        expired: await sign({ ...claims, iat: now() - 7200, exp: now() - 600 }),
        otherIssuer: await sign({ ...claims, iss: "https://other-issuer.example/" }),
        issuerWithoutSlash: await sign({ ...claims, iss: "https://issuer.example" }),
        otherAudience: await sign({ ...claims, aud: "https://other-api.example" }),
        noExpiry: await sign({ ...claims, exp: undefined }),
        emptySubject: await sign({ ...claims, sub: "" }),
        blankSubject: await sign({ ...claims, sub: "   " }),
        notYetValid: await sign({ ...claims, nbf: now() + 600 }),
        nonStringScope: await sign({ ...claims, scope: ["workout:read"] }),
        hs256: await new SignJWT(claims)
            .setProtectedHeader({ alg: "HS256", kid: "fixture" })
            .sign(new TextEncoder().encode("shared-secret-sentinel-0123456789abcdef")),
    };
    const valid = await sign(claims);
    const cases: [string, Record<string, string | string[]>, string, "invalid_token" | undefined][] = [
        ["no credentials", {}, "POST", undefined],
        ["no credentials on GET", {}, "GET", undefined],
        ["no credentials on DELETE", {}, "DELETE", undefined],
        ["Basic scheme", { authorization: "Basic cGFyaXR5OnNlY3JldA==" }, "POST", "invalid_token"],
        ["empty Bearer", { authorization: "Bearer " }, "POST", "invalid_token"],
        ["duplicate Authorization headers", { authorization: [`Bearer ${valid}`, `Bearer ${valid}`] }, "POST", "invalid_token"],
        ...Object.entries(tokens).map(([name, token]) => {
            return [name, { authorization: `Bearer ${token}` }, "POST", "invalid_token"] as [string, Record<string, string>, string, "invalid_token"];
        }),
    ];

    try {
        for (const [name, headers, method, error] of cases) {
            const reply = await send(server.url, { method, headers });
            const expectedChallenge = `Bearer resource_metadata="${metadataUrl}"${error ? ', error="invalid_token"' : ""}`;

            assert.equal(reply.status, 401, name);
            assert.equal(reply.headers["www-authenticate"], expectedChallenge, name);
            assert.deepEqual(JSON.parse(reply.body), { error: "invalid_token" }, name);
            assert.doesNotMatch(reply.body, /eyJ|sentinel/, name);
        }

        assert.equal(counters.resolutions.length, 0);
        assert.equal(counters.handled.length, 0);
    } finally {
        await server.close();
    }

    const output = logs();

    for (const token of [...Object.values(tokens), valid]) {
        assert.ok(!output.includes(token), "the log omits bearer tokens");
    }
    assert.doesNotMatch(output, /sentinel|Bearer|issuer\.example|api\.example/);
});

test("a valid token resolves the user once and attaches an immutable caller before the handler", async () => {
    const { server, counters, logs } = await startFixture();

    try {
        const token = await sign({ ...validClaims(), scope: "workout:read workout:read unknown:scope" });
        const reply = await send(server.url, { headers: { authorization: `Bearer ${token}` } });

        assert.equal(reply.status, 200);
        assert.equal(counters.resolutions.length, 1);
        assert.deepEqual(counters.resolutions[0], {
            issuer: configuration.issuer,
            subject,
            scopes: ["workout:read", "unknown:scope"],
        });
        assert.equal(counters.handled.length, 1);

        const handledRequest = counters.handled[0];
        const authInfo = handledRequest.auth;

        assert.ok(authInfo);
        assert.equal(authInfo.token, "", "the raw token is not forwarded to tools");
        assert.equal(authInfo.clientId, "");
        assert.equal(authInfo.resourceMetadataUrl, metadataUrl);
        assert.ok(Object.isFrozen(authInfo));
        assert.ok(Object.isFrozen(authInfo.extra));
        assert.throws(() => authInfo.scopes.push("workout:write"), TypeError);

        const descriptor = Object.getOwnPropertyDescriptor(handledRequest, "auth");

        assert.equal(descriptor?.writable, false);
        assert.equal(descriptor?.configurable, false);
        assert.throws(() => {
            (handledRequest as { auth?: AuthInfo }).auth = { token: "", clientId: "", scopes: ["workout:write"] };
        }, TypeError);

        const context = authenticatedRequest(authInfo);

        assert.deepEqual(context, {
            principal: { issuer: configuration.issuer, subject },
            userId: "resolved-user-id",
            scopes: ["workout:read", "unknown:scope"],
        });
        assert.ok(Object.isFrozen(context));
        assert.ok(Object.isFrozen(context.principal));
        assert.ok(Object.isFrozen(context.scopes));
        assert.equal(context.scopes, authInfo.scopes, "one frozen scope list");
        assert.doesNotMatch(JSON.stringify(authInfo), /claim-name-sentinel|claim-email-sentinel|eyJ/);

        // Each request authenticates and resolves independently.
        await send(server.url, { headers: { authorization: `Bearer ${token}` } });

        assert.equal(counters.resolutions.length, 2);
        assert.notEqual(counters.handled[1].auth, authInfo);
    } finally {
        await server.close();
    }

    assert.doesNotMatch(logs(), /sentinel|resolved-user-id|eyJ|issuer\.example/);
});

test("verifier and identity-store outages return a generic 500, never invalid_token", async () => {
    for (const failure of ["verifier", "identity store"] as const) {
        const { server, counters, logs } = await startFixture({
            authentication: {
                verify: async token => {
                    if (failure === "verifier") {
                        throw new Error("Access token verification is unavailable. provider-secret-sentinel");
                    }

                    return verify(token);
                },
                resolveUser: async identity => {
                    counters.resolutions.push(identity);

                    throw new Error("database-secret-sentinel postgresql://user@db/workout");
                },
            },
        });

        try {
            const token = await sign(validClaims());
            const reply = await send(server.url, { headers: { authorization: `Bearer ${token}` } });

            assert.equal(reply.status, 500, failure);
            assert.equal(reply.headers["www-authenticate"], undefined, failure);

            const requestId = reply.headers["x-request-id"];

            assert.equal(typeof requestId, "string", failure);
            assert.deepEqual(JSON.parse(reply.body), {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32603, message: "Internal server error", data: { code: "INTERNAL_ERROR", requestId } },
            });
            assert.equal(counters.resolutions.length, failure === "verifier" ? 0 : 1, failure);
            assert.equal(counters.handled.length, 0, failure);
        } finally {
            await server.close();
        }

        const output = logs();

        assert.match(output, /"event":"application_failed"/);
        assert.doesNotMatch(output, /sentinel|postgresql|Bearer|eyJ|issuer\.example/);
    }
});

test("the xmcp adapter serves authenticated callers and drains a call admitted during shutdown", async () => {
    let releaseResolution: () => void = () => {};
    let resolutionEntered: () => void = () => {};
    const resolutionStarted = new Promise<void>(resolve => {
        resolutionEntered = resolve;
    });
    const resolutionGate = new Promise<void>(resolve => {
        releaseResolution = resolve;
    });
    let gateResolutions = false;
    const { server } = await startFixture({
        mcpHandler: "xmcp",
        authentication: {
            resolveUser: async () => {
                if (gateResolutions) {
                    resolutionEntered();
                    await resolutionGate;
                }

                return { id: "resolved-user-id" };
            },
        },
    });
    const token = await sign(validClaims());
    const client = new Client({ name: "auth", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });

    try {
        const unauthenticated = new Client({ name: "anonymous", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });

        await assert.rejects(
            unauthenticated.connect(new StreamableHTTPClientTransport(server.url)).then(() => unauthenticated.listTools()),
        );
        await unauthenticated.close();

        await client.connect(new StreamableHTTPClientTransport(server.url, {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
        }));

        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["server_status", "whoami"]);

        gateResolutions = true;

        const inFlight = client.callTool({ name: "server_status", arguments: {} });

        await resolutionStarted;

        const closing = server.close();

        releaseResolution();

        const result = await inFlight;

        assert.deepEqual(result.structuredContent && Object.keys(result.structuredContent), ["status", "service", "version"]);
        await closing;
    } finally {
        releaseResolution();
        await client.close();
        await server.close();
    }
});

test("the production entry point refuses to start without OAuth or database configuration", () => {
    const base = {
        PATH: process.env.PATH ?? "",
        MCP_HOST: "127.0.0.1",
        MCP_PORT: "0",
        OAUTH_ISSUER: "https://issuer.example/",
        OAUTH_AUDIENCE: "https://api.example",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/workout",
    };

    for (const missing of ["OAUTH_ISSUER", "OAUTH_AUDIENCE", "DATABASE_URL"] as const) {
        // Blank rather than absent: a project .env never overrides an exported
        // variable, so a local .env cannot fill the gap during this check.
        const env: Record<string, string> = { ...base, [missing]: "" };

        const result = spawnSync(process.execPath, ["dist/index.js"], { env, encoding: "utf8", timeout: 10_000 });

        assert.equal(result.status, 1, missing);
        assert.equal(result.stdout, "", missing);
        assert.equal(JSON.parse(result.stderr).event, "startup_failed", missing);
    }
});

test("tools read the caller only from a host-built, frozen context", () => {
    assert.throws(() => authenticatedRequest(undefined), /unavailable/);
    assert.throws(() => authenticatedRequest({ token: "", clientId: "", scopes: [] }), /unavailable/);

    // A look-alike object that the host did not freeze is rejected.
    assert.throws(() => authenticatedRequest({
        token: "",
        clientId: "",
        scopes: [],
        extra: {
            workoutAuthentication: {
                principal: { issuer: "https://issuer.example/", subject: "forged" },
                userId: "forged-user",
                scopes: ["workout:write"],
            },
        },
    }), /unavailable/);
});

test("loopback Host and Origin checks answer 403 before the bearer gate verifies anything", async () => {
    let verifications = 0;
    const { server, counters } = await startFixture({
        authentication: {
            verify: async token => {
                verifications++;

                return verify(token);
            },
        },
    });
    const valid = await sign(validClaims());

    try {
        const rejected: [string, Record<string, string>][] = [
            ["remote Host without credentials", { host: "remote.example" }],
            ["remote Host with a valid token", { host: "remote.example", authorization: `Bearer ${valid}` }],
            ["remote Origin without credentials", { origin: "https://remote.example" }],
            ["remote Origin with a valid token", { origin: "https://remote.example", authorization: `Bearer ${valid}` }],
            ["null Origin with a valid token", { origin: "null", authorization: `Bearer ${valid}` }],
        ];

        for (const [name, headers] of rejected) {
            const reply = await send(server.url, { headers });

            assert.equal(reply.status, 403, name);
            assert.equal(reply.headers["www-authenticate"], undefined, name);
        }

        assert.equal(verifications, 0);
        assert.equal(counters.resolutions.length, 0);
        assert.equal(counters.handled.length, 0);
    } finally {
        await server.close();
    }
});

test("every HTTP method and every routable spelling of /mcp passes through the bearer gate", async () => {
    let verifications = 0;
    const { server, counters } = await startFixture({
        authentication: {
            verify: async token => {
                verifications++;

                return verify(token);
            },
        },
    });
    const expectedChallenge = `Bearer resource_metadata="${metadataUrl}"`;

    // Raw request targets: node:http sends the path exactly as written.
    function sendPath(method: string, path: string): Promise<RawReply> {
        return send(new URL(server.url.origin), { method, headers: {}, body: "{}", path });
    }

    try {
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "PROPFIND", "TRACE", "QUERY"]) {
            const reply = await sendPath(method, "/mcp");

            assert.equal(reply.status, 401, method);
            assert.equal(reply.headers["www-authenticate"], expectedChallenge, method);
        }

        // Express matches case-insensitively, ignores a trailing slash, and the
        // gate's app.use also covers sub-paths, so each variant is challenged.
        for (const path of ["/mcp/", "/MCP", "/Mcp/", "/mcp?x=1", "/mcp#fragment", "/mcp//", "/mcp/..", "/mcp/%2e%2e", "/mcp/anything"]) {
            const reply = await sendPath("POST", path);

            assert.equal(reply.status, 401, path);
            assert.equal(reply.headers["www-authenticate"], expectedChallenge, path);
        }

        // Spellings Express does not route to /mcp at all never reach the handler either.
        for (const path of ["/mcp;x", "//mcp", "/%6dcp", "/mcp%2F", "/x/../mcp", "/./mcp", "/mcp%20", "/mcp."]) {
            const reply = await sendPath("POST", path);

            assert.equal(reply.status, 404, path);
        }

        assert.equal(verifications, 0);
        assert.equal(counters.resolutions.length, 0);
        assert.equal(counters.handled.length, 0);
    } finally {
        await server.close();
    }
});

test("concurrent callers each reach the handler with their own subject, user, and scopes", async () => {
    const callers = Array.from({ length: 8 }, (_, index) => ({
        subject: `concurrent-subject-${index}`,
        scope: index % 2 === 0 ? "workout:read" : "workout:read workout:write",
        // Earlier callers resolve last, so completions interleave.
        delayMs: (8 - index) * 15,
    }));
    const delays = new Map(callers.map(caller => [caller.subject, caller.delayMs]));
    const echoCaller: McpHandler = async (handledRequest, response) => {
        response.status(200).json(authenticatedRequest(handledRequest.auth));
    };
    const { server, counters } = await startFixture({
        mcpHandler: echoCaller,
        authentication: {
            resolveUser: async identity => {
                counters.resolutions.push(identity);
                await new Promise(resolve => setTimeout(resolve, delays.get(identity.subject)));

                return { id: `user-of-${identity.subject}` };
            },
        },
    });

    try {
        const replies = await Promise.all(callers.map(async caller => {
            const token = await sign({ ...validClaims(), sub: caller.subject, scope: caller.scope });

            return send(server.url, { headers: { authorization: `Bearer ${token}` } });
        }));

        replies.forEach((reply, index) => {
            const caller = callers[index];

            assert.equal(reply.status, 200, caller.subject);
            assert.deepEqual(JSON.parse(reply.body), {
                principal: { issuer: configuration.issuer, subject: caller.subject },
                userId: `user-of-${caller.subject}`,
                scopes: caller.scope.split(" "),
            }, caller.subject);
        });

        assert.equal(counters.resolutions.length, callers.length, "one resolution per request");
    } finally {
        await server.close();
    }
});

test("JWKS outages during verification return a generic 500 while an unknown key id stays invalid_token", async () => {
    const outages: [string, Error][] = [
        ["JWKS timeout", new errors.JWKSTimeout()],
        ["invalid JWKS document", new errors.JWKSInvalid()],
        ["JWKS network failure", new TypeError("fetch failed jwks-secret-sentinel")],
    ];
    const token = await sign(validClaims());

    for (const [name, outage] of outages) {
        const { server, counters, logs } = await startFixture({
            authentication: {
                verify: jwtAccessTokenVerifier(configuration, async () => {
                    throw outage;
                }),
            },
        });

        try {
            const reply = await send(server.url, { headers: { authorization: `Bearer ${token}` } });

            assert.equal(reply.status, 500, name);
            assert.equal(reply.headers["www-authenticate"], undefined, name);
            assert.equal(JSON.parse(reply.body).error.code, -32603, name);
            assert.equal(counters.resolutions.length, 0, name);
            assert.equal(counters.handled.length, 0, name);
        } finally {
            await server.close();
        }

        assert.doesNotMatch(logs(), /sentinel|eyJ|JWKS/, name);
    }

    const otherKeySet = createLocalJWKSet({ keys: [{ ...await exportJWK(otherKeys.publicKey), kid: "other", alg: "RS256" }] });
    const { server, counters } = await startFixture({
        authentication: { verify: jwtAccessTokenVerifier(configuration, otherKeySet) },
    });

    try {
        const reply = await send(server.url, { headers: { authorization: `Bearer ${token}` } });

        assert.equal(reply.status, 401);
        assert.equal(reply.headers["www-authenticate"], `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`);
        assert.equal(counters.resolutions.length, 0);
    } finally {
        await server.close();
    }
});

test("tools reject a frozen context whose principal or scopes are mutable, or whose user id is empty", () => {
    const principal = Object.freeze({ issuer: "https://issuer.example/", subject: "forged" });
    const scopes = Object.freeze(["workout:read"]);
    const lookalikes: [string, unknown][] = [
        ["mutable principal", Object.freeze({ principal: { ...principal }, userId: "user", scopes })],
        ["mutable scopes", Object.freeze({ principal, userId: "user", scopes: ["workout:read"] })],
        ["empty user id", Object.freeze({ principal, userId: "", scopes })],
        ["non-string scope", Object.freeze({ principal, userId: "user", scopes: Object.freeze([1]) })],
    ];

    for (const [name, workoutAuthentication] of lookalikes) {
        const authInfo = { token: "", clientId: "", scopes: [], extra: { workoutAuthentication } } as AuthInfo;

        assert.throws(() => authenticatedRequest(authInfo), /unavailable/, name);
    }
});
