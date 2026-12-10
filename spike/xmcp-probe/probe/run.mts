/**
 * WOR-23 xmcp probe runner. Starts an offline HTTPS issuer (discovery + JWKS),
 * runs the built xmcp server (dist/http.js) on loopback ports 39100-39199, and
 * prints one evidence line per check. Exit code is non-zero if a check that
 * represents current required behavior fails; OBSERVED lines record facts that
 * are gaps rather than pass/fail requirements.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { generate } from "selfsigned";

const PROBE_DIR = new URL("..", import.meta.url).pathname;
const ISSUER_PORT = 39150;
// xmcp.config.ts fixes http.port = 39110 (xmcp's config default of 3001
// overrides the PORT env var). Further instances rely on xmcp's automatic
// "port in use, trying +1" fallback, so every bound port is asserted in range.
const CONFIGURED_PORT = 39110;
const ISSUER = `https://127.0.0.1:${ISSUER_PORT}/`;
const AUDIENCE = "https://workout.probe.test/mcp";
const METADATA_URL = "https://workout.probe.test/.well-known/oauth-protected-resource";
const DATABASE_URL = "postgresql://probe:probe@127.0.0.1:39199/probe";

let failures = 0;

function pass(question: string, label: string, detail = ""): void {
    console.log(`PASS     ${question} ${label}${detail ? ` -- ${detail}` : ""}`);
}

function observed(question: string, label: string, detail = ""): void {
    console.log(`OBSERVED ${question} ${label}${detail ? ` -- ${detail}` : ""}`);
}

async function check(question: string, label: string, body: () => Promise<string | void>): Promise<void> {
    try {
        const detail = await body();
        pass(question, label, detail ?? "");
    } catch (error) {
        failures += 1;
        const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
        console.log(`FAIL     ${question} ${label} -- ${message}`);
    }
}

// ---------------------------------------------------------------- issuer

interface Issuer {
    readonly server: HttpsServer;
    readonly hits: string[];
    readonly caFile: string;
    readonly sign: (claims: Record<string, unknown>, options?: { key?: "trusted" | "untrusted" }) => Promise<string>;
    readonly publicJwk: JWK;
}

async function startIssuer(workDir: string): Promise<Issuer> {
    const pems = await generate([{ name: "commonName", value: "127.0.0.1" }], {
        keySize: 2048,
        algorithm: "sha256",
        extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
    });
    const caFile = join(workDir, "issuer-ca.pem");

    writeFileSync(caFile, pems.cert);

    const trusted = await generateKeyPair("RS256", { extractable: true });
    const untrusted = await generateKeyPair("RS256", { extractable: true });
    const publicJwk: JWK = { ...(await exportJWK(trusted.publicKey)), kid: "probe-key", alg: "RS256", use: "sig" };
    const hits: string[] = [];

    const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (request, response) => {
        hits.push(request.url ?? "");
        response.setHeader("content-type", "application/json");

        if (request.url === "/.well-known/openid-configuration") {
            response.end(JSON.stringify({ issuer: ISSUER, jwks_uri: `${ISSUER}.well-known/jwks.json` }));
            return;
        }

        if (request.url === "/.well-known/jwks.json") {
            response.end(JSON.stringify({ keys: [publicJwk] }));
            return;
        }

        response.statusCode = 404;
        response.end("{}");
    });

    await new Promise<void>(resolve => {
        server.listen(ISSUER_PORT, "127.0.0.1", resolve);
    });

    const sign = async (claims: Record<string, unknown>, options: { key?: "trusted" | "untrusted" } = {}) => {
        const key = options.key === "untrusted" ? untrusted.privateKey : trusted.privateKey;

        return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "probe-key" }).sign(key);
    };

    return { server, hits, caFile, sign, publicJwk };
}

function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        iss: ISSUER,
        aud: AUDIENCE,
        sub: "auth0|probe-user",
        exp: nowSeconds() + 600,
        iat: nowSeconds(),
        scope: "openid workout:read",
        ...overrides,
    };
}

function withoutClaim(name: string): Record<string, unknown> {
    const value = claims();

    delete value[name];

    return value;
}

// ---------------------------------------------------------------- server

interface RunningServer {
    readonly child: ChildProcess;
    readonly url: URL;
    readonly output: () => string;
    readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function startXmcp(issuer: Issuer, env: Record<string, string> = {}, cwd = PROBE_DIR): Promise<RunningServer> {
    let output = "";
    const child = spawn(process.execPath, ["dist/http.js"], {
        cwd,
        env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            OAUTH_ISSUER: ISSUER,
            OAUTH_AUDIENCE: AUDIENCE,
            DATABASE_URL,
            NODE_EXTRA_CA_CERTS: issuer.caFile,
            XMCP_TELEMETRY_DISABLED: "true",
            ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const listening = new Promise<number>((resolve, reject) => {
        const onData = (chunk: Buffer) => {
            output += chunk.toString();
            const match = output.match(/MCP Server running on http:\/\/127\.0\.0\.1:(\d+)/);

            if (match) {
                resolve(Number(match[1]));
            }
        };

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        void exited.then(() => reject(new Error(`server exited before listening: ${output.slice(0, 400)}`)));
        setTimeout(() => reject(new Error("server did not start within 15s")), 15_000).unref();
    });
    const actualPort = await listening.catch(error => {
        child.kill("SIGKILL");
        throw error;
    });

    if (actualPort < 39100 || actualPort > 39199) {
        child.kill("SIGKILL");
        throw new Error(`xmcp bound port ${actualPort}, outside the probe range 39100-39199; aborting`);
    }

    return {
        child,
        url: new URL(`http://127.0.0.1:${actualPort}/mcp`),
        output: () => output,
        exited,
    };
}

function mcpPost(url: URL, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
        },
        body: JSON.stringify(body),
    });
}

/** node:http request, so Host and Origin can be set exactly (fetch forbids Host). */
interface RawResponse {
    readonly status: number;
    readonly body: string;
    readonly headers: Record<string, string | string[] | undefined>;
}

function rawPost(url: URL, headers: Record<string, string>, body: unknown): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2026-07-28",
                ...headers,
            },
        }, response => {
            let text = "";

            response.setEncoding("utf8");
            response.on("data", chunk => {
                text += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text, headers: response.headers }));
        });

        request.on("error", reject);
        request.end(JSON.stringify(body));
    });
}

function toolCall(name: string, args: Record<string, unknown> = {}) {
    return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
}

async function connectClient(url: URL, token: string): Promise<Client> {
    const client = new Client(
        { name: "wor-23-probe", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const transport = new StreamableHTTPClientTransport(url, {
        fetch: (input, init) => {
            const headers = new Headers(init?.headers);

            headers.set("authorization", `Bearer ${token}`);

            return fetch(input, { ...init, headers });
        },
    });

    await client.connect(transport);

    return client;
}

function structured(result: unknown): Record<string, unknown> {
    const value = (result as { structuredContent?: Record<string, unknown> }).structuredContent;

    assert.ok(value, `no structuredContent in ${JSON.stringify(result).slice(0, 200)}`);

    return value;
}

function canConnect(host: string, port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = netConnect({ host, port });

        socket.setTimeout(1_000);
        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", () => resolve(false));
        socket.once("timeout", () => {
            socket.destroy();
            resolve(false);
        });
    });
}

// ---------------------------------------------------------------- checks

async function q1(server: RunningServer, readToken: string): Promise<void> {
    const sdkBundled = !/require\("@modelcontextprotocol\//.test(readFileSync(join(PROBE_DIR, "dist/http.js"), "utf8"));

    observed("Q1", "dist/http.js has no require of @modelcontextprotocol/*", `SDK code is bundled into the build: ${sdkBundled}`);

    await check("Q1", "official v2 client pinned to 2026-07-28 negotiates, lists, and calls", async () => {
        const client = await connectClient(server.url, readToken);

        try {
            const tools = (await client.listTools()).tools.map(tool => tool.name).sort();
            const result = await client.callTool({ name: "whoami", arguments: {} });

            assert.deepEqual(tools, ["database_probe", "whoami"]);
            assert.equal(client.getProtocolEra(), "modern");
            assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
            assert.equal(result.isError ?? false, false);

            return `era=${client.getProtocolEra()} version=${client.getNegotiatedProtocolVersion()} tools=${tools.join(",")}`;
        } finally {
            await client.close();
        }
    });
}

async function q2(server: RunningServer, issuer: Issuer, deadIssuer: RunningServer): Promise<void> {
    await check("Q2", "protected-resource metadata is public and exact", async () => {
        const response = await fetch(new URL("/.well-known/oauth-protected-resource", server.url));

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            resource: AUDIENCE,
            authorization_servers: [ISSUER],
            bearer_methods_supported: ["header"],
            scopes_supported: ["workout:read", "workout:write"],
        });
    });

    await check("Q2", "missing credentials: 401 with resource_metadata challenge only", async () => {
        const response = await mcpPost(server.url, toolCall("whoami"));

        assert.equal(response.status, 401);
        assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${METADATA_URL}"`);
        assert.deepEqual(await response.json(), { error: "invalid_token" });
    });

    const rejected: Array<[string, () => Promise<string>]> = [
        ["malformed bearer", async () => "not a jwt!"],
        ["wrong issuer", () => issuer.sign(claims({ iss: "https://evil.example/" }))],
        ["wrong audience", () => issuer.sign(claims({ aud: "https://other.example/mcp" }))],
        ["missing exp", () => issuer.sign(withoutClaim("exp"))],
        ["missing sub", () => issuer.sign(withoutClaim("sub"))],
        ["blank sub", () => issuer.sign(claims({ sub: "  " }))],
        ["expired", () => issuer.sign(claims({ exp: nowSeconds() - 120 }))],
        ["not yet valid", () => issuer.sign(claims({ nbf: nowSeconds() + 600 }))],
        ["non-string scope", () => issuer.sign(claims({ scope: ["workout:read"] }))],
        ["unknown signing key", () => issuer.sign(claims(), { key: "untrusted" })],
        ["HS256 alg", async () => {
            return new SignJWT(claims()).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("x".repeat(32)));
        }],
    ];

    for (const [label, makeToken] of rejected) {
        await check("Q2", `${label}: 401 invalid_token challenge`, async () => {
            const response = await mcpPost(server.url, toolCall("whoami"), { authorization: `Bearer ${await makeToken()}` });

            assert.equal(response.status, 401);
            assert.equal(
                response.headers.get("www-authenticate"),
                `Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`,
            );
        });
    }

    await check("Q2", "duplicate Authorization headers: 401", async () => {
        const token = await issuer.sign(claims());
        const status = await new Promise<number>((resolve, reject) => {
            const socket = netConnect({ host: "127.0.0.1", port: Number(server.url.port) }, () => {
                const body = JSON.stringify(toolCall("whoami"));

                socket.write([
                    "POST /mcp HTTP/1.1",
                    `Host: 127.0.0.1:${server.url.port}`,
                    "Content-Type: application/json",
                    "Accept: application/json, text/event-stream",
                    "MCP-Protocol-Version: 2026-07-28",
                    `Authorization: Bearer ${token}`,
                    `Authorization: Bearer ${token}`,
                    `Content-Length: ${Buffer.byteLength(body)}`,
                    "Connection: close",
                    "",
                    body,
                ].join("\r\n"));
            });
            let text = "";

            socket.on("data", chunk => {
                text += chunk.toString();
            });
            socket.on("end", () => resolve(Number(text.split(" ")[1])));
            socket.on("error", reject);
        });

        assert.equal(status, 401);
    });

    await check("Q2", "discovery used only the configured issuer", async () => {
        const unique = [...new Set(issuer.hits)].sort();

        assert.deepEqual(unique, ["/.well-known/jwks.json", "/.well-known/openid-configuration"]);

        return `issuer requests=${issuer.hits.length} paths=${unique.join(",")}`;
    });

    await check("Q2", "issuer unavailable: generic 500, not 401", async () => {
        const token = await issuer.sign(claims());
        const response = await mcpPost(deadIssuer.url, toolCall("whoami"), { authorization: `Bearer ${token}` });
        const text = await response.text();

        assert.equal(response.status, 500);
        assert.equal(response.headers.get("www-authenticate"), null);
        assert.doesNotMatch(text, /Error:|node_modules|\/Users\//);
    });
}

async function q3(server: RunningServer, issuer: Issuer): Promise<void> {
    await check("Q3", "principal and scopes reach the tool via extra.authInfo and getRequestContext()", async () => {
        const client = await connectClient(server.url, await issuer.sign(claims()));

        try {
            const evidence = structured(await client.callTool({ name: "whoami", arguments: {} }));

            assert.deepEqual(evidence.principal, { issuer: ISSUER, subject: "auth0|probe-user" });
            assert.deepEqual(evidence.scopes, ["openid", "workout:read"]);
            assert.equal(evidence.tokenForwarded, false);
            assert.equal(evidence.extraEqualsContext, true);
            assert.equal(evidence.authInfoFrozen, true);
            assert.equal(evidence.scopesFrozen, true);
            assert.equal(evidence.principalFrozen, true);
            assert.equal(evidence.scopesMutationRejected, true);

            return `extraEqualsContext=${evidence.extraEqualsContext} authInfoFrozen=${evidence.authInfoFrozen} `
                + `scopesFrozen=${evidence.scopesFrozen} principalFrozen=${evidence.principalFrozen} `
                + `scopesMutationRejected=${evidence.scopesMutationRejected}`;
        } finally {
            await client.close();
        }
    });

    await check("Q3", "concurrent calls keep their own principal and request-local values", async () => {
        const subjects = ["auth0|alpha", "auth0|bravo", "auth0|charlie", "auth0|delta"];
        const clients = await Promise.all(subjects.map(async subject => {
            return connectClient(server.url, await issuer.sign(claims({ sub: subject })));
        }));

        try {
            const results = await Promise.all(clients.map((client, index) => {
                return client.callTool({ name: "whoami", arguments: { delayMs: 400 - index * 100 } });
            }));

            results.forEach((result, index) => {
                const evidence = structured(result);

                assert.equal((evidence.principal as { subject: string }).subject, subjects[index]);
                assert.equal(evidence.contextValueAfterDelay, subjects[index]);
                assert.equal(evidence.contextAuthAfterDelay, subjects[index]);
            });

            return `${subjects.length} overlapping calls isolated`;
        } finally {
            await Promise.all(clients.map(client => client.close()));
        }
    });
}

async function q4(server: RunningServer, issuer: Issuer): Promise<void> {
    await check("Q4", "read-only token calling write tool: 403 insufficient_scope before execution", async () => {
        // Positive control: tool markers from the server child are captured (whoami ran in Q1/Q3).
        assert.match(server.output(), /probe:tool_executed whoami/);

        const before = server.output().split("probe:tool_executed database_probe").length;
        const token = await issuer.sign(claims({ scope: "workout:read" }));
        const response = await mcpPost(server.url, toolCall("database_probe"), { authorization: `Bearer ${token}` });

        assert.equal(response.status, 403);
        assert.equal(
            response.headers.get("www-authenticate"),
            `Bearer error="insufficient_scope", scope="workout:write", resource_metadata="${METADATA_URL}"`,
        );
        assert.deepEqual(await response.json(), { error: "insufficient_scope", scope: "workout:write" });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(server.output().split("probe:tool_executed database_probe").length, before);
    });

    await check("Q4", "write does not imply read: write-only token calling whoami gets 403", async () => {
        const token = await issuer.sign(claims({ scope: "workout:write" }));
        const response = await mcpPost(server.url, toolCall("whoami"), { authorization: `Bearer ${token}` });

        assert.equal(response.status, 403);
        assert.match(response.headers.get("www-authenticate") ?? "", /scope="workout:read"/);
    });

    await check("Q4", "official client surfaces the 403 as a rejected call", async () => {
        const client = await connectClient(server.url, await issuer.sign(claims({ scope: "workout:read" })));

        try {
            await assert.rejects(() => client.callTool({ name: "database_probe", arguments: {} }));
        } finally {
            await client.close();
        }
    });
}

async function q5(server: RunningServer, issuer: Issuer): Promise<void> {
    await check("Q5", "bundled Prisma client constructs; query fails as a connection error", async () => {
        const client = await connectClient(server.url, await issuer.sign(claims({ scope: "workout:write" })));

        const before = server.output().split("probe:tool_executed database_probe").length;

        try {
            const evidence = structured(await client.callTool({ name: "database_probe", arguments: {} }));

            // Positive control for the Q4 "did not run" marker count.
            assert.ok(server.output().split("probe:tool_executed database_probe").length > before, "database_probe marker not captured");
            assert.equal(evidence.constructed, true);
            assert.equal(evidence.connected, false);
            assert.equal(evidence.bundlingError, false);
            assert.equal(evidence.adapterErrorKind, "DatabaseNotReachable");

            return `errorName=${evidence.errorName} errorCode=${evidence.errorCode} adapterErrorKind=${evidence.adapterErrorKind}`;
        } finally {
            await client.close();
        }
    });
}

async function q6(server: RunningServer, issuer: Issuer, deadIssuerPort: string): Promise<void> {
    await check("Q6", "listener is loopback only", async () => {
        const external = Object.values(networkInterfaces()).flat()
            .find(address => address && address.family === "IPv4" && !address.internal);

        assert.equal(await canConnect("127.0.0.1", Number(server.url.port)), true);

        if (!external) {
            return "no non-loopback IPv4 interface available; only loopback connect verified";
        }

        assert.equal(await canConnect(external.address, Number(server.url.port)), false);

        return `connection via non-loopback interface refused`;
    });

    // Capture a valid modern tools/call exactly as the official client sends it,
    // then replay it with a hostile Host or Origin; the unmodified replay is the control.
    const token = await issuer.sign(claims());
    let captured: { body: string; headers: Record<string, string> } | undefined;
    const capturing = new Client(
        { name: "wor-23-capture", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );

    await capturing.connect(new StreamableHTTPClientTransport(server.url, {
        fetch: (input, init) => {
            const headers = new Headers(init?.headers);

            headers.set("authorization", `Bearer ${token}`);

            if (typeof init?.body === "string" && init.body.includes("\"tools/call\"")) {
                captured = { body: init.body, headers: Object.fromEntries(headers.entries()) };
            }

            return fetch(input, { ...init, headers });
        },
    }));
    await capturing.callTool({ name: "whoami", arguments: {} });
    await capturing.close();
    assert.ok(captured, "no tools/call captured");

    const replay = captured;
    const control = await rawPost(server.url, replay.headers, JSON.parse(replay.body));

    observed("Q6", "default CORS on an authenticated /mcp response", `access-control-allow-origin=${control.headers["access-control-allow-origin"] ?? "absent"}`);

    const crossSiteHeaders: Array<[string, Record<string, string>, number]> = [
        ["control (unmodified replay)", {}, 200],
        ["Host: localhost:<port>", { host: `localhost:${server.url.port}` }, 200],
        ["Host: remote.example", { host: "remote.example" }, 403],
        ["Host: 127.0.0.1.remote.example", { host: "127.0.0.1.remote.example" }, 403],
        ["Origin: https://remote.example", { origin: "https://remote.example" }, 403],
        ["Origin: null", { origin: "null" }, 403],
    ];

    for (const [label, headers, expected] of crossSiteHeaders) {
        await check("Q6", `${label} -> ${expected} (probe middleware Host/Origin workaround)`, async () => {
            const response = await rawPost(server.url, { ...replay.headers, ...headers }, JSON.parse(replay.body));

            assert.equal(response.status, expected);
        });
    }

    // Control for the workaround: the same build without src/middleware.ts,
    // i.e. xmcp's own server with no probe Host/Origin check.
    const bare = await startXmcp(issuer, {}, buildVariant("bare", { dropMiddleware: true }));

    try {
        const response = await rawPost(bare.url, { ...replay.headers, host: "remote.example" }, JSON.parse(replay.body));

        observed("Q6", "xmcp's own server without probe middleware, Host: remote.example",
            `port=${bare.url.port} status=${response.status} body=${response.body.slice(0, 60)}`);
    } finally {
        bare.child.kill("SIGKILL");
        await bare.exited;
    }

    observed("Q6", "second instance while the configured port is taken", `configured=${CONFIGURED_PORT} actual=${deadIssuerPort}`);

    const idle = await startXmcp(issuer);

    idle.child.kill("SIGINT");

    const idleExit = await idle.exited;

    observed("Q6", "SIGINT on idle server", `port=${idle.url.port} exit code=${idleExit.code} signal=${idleExit.signal}`);

    // In-flight request + database pool at SIGTERM. The pool exists because
    // Q5 already ran database_probe in this process.
    const client = await connectClient(server.url, await issuer.sign(claims()));
    const inFlight = client.callTool({ name: "whoami", arguments: { delayMs: 1_500 } })
        .then(() => "completed", (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`);

    await new Promise(resolve => setTimeout(resolve, 300));
    server.child.kill("SIGTERM");

    const [outcome, exit] = await Promise.all([inFlight, server.exited]);
    const lines = server.output().split("\n").filter(line => line.startsWith("probe:pool") || line.startsWith("probe:exit"));

    observed("Q6", "SIGTERM with 1.5s tool call in flight", `client=${outcome.slice(0, 80)}`);
    observed("Q6", "SIGTERM process exit", `code=${exit.code} signal=${exit.signal}`);
    observed("Q6", "pool instrumentation", lines.join(" | ") || "no markers");
    await client.close().catch(() => undefined);
}

// ---------------------------------------------------------------- adapter mode

const ADAPTER_PORT = 39130;

/**
 * Workaround evidence for Q6/Q7: build the same sources with
 * experimental.adapter = "express" into .probe/adapter, then mount the
 * generated xmcpHandler in this process behind an application-owned Express
 * listener, the probe's auth middleware (local JWKS, same verifier rules),
 * and an application-owned graceful shutdown.
 */
function buildAdapter(): string {
    return join(buildVariant("adapter", { adapter: true }), ".xmcp/adapter/index.js");
}

/** Build a copy of the probe sources into .probe/<name> and return its directory. */
function buildVariant(name: string, options: { adapter?: boolean; dropMiddleware?: boolean }): string {
    const dir = join(PROBE_DIR, ".probe", name);
    let config = readFileSync(join(PROBE_DIR, "xmcp.config.ts"), "utf8");

    if (options.adapter) {
        config = config.replace("  http: {", "  experimental: { adapter: \"express\" },\n  http: {");
        assert.ok(config.includes("adapter: \"express\""), "could not derive adapter config");
    }

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(join(PROBE_DIR, "src"), join(dir, "src"), { recursive: true });

    if (options.dropMiddleware) {
        rmSync(join(dir, "src/middleware.ts"));
    }

    cpSync(join(PROBE_DIR, "tsconfig.json"), join(dir, "tsconfig.json"));
    cpSync(join(PROBE_DIR, "package.json"), join(dir, "package.json"));
    writeFileSync(join(dir, "xmcp.config.ts"), config);
    symlinkSync(join(PROBE_DIR, "node_modules"), join(dir, "node_modules"), "dir");

    const build = spawnSync(join(PROBE_DIR, "node_modules/.bin/xmcp"), ["build"], {
        cwd: dir,
        env: { ...process.env, XMCP_TELEMETRY_DISABLED: "true" },
        encoding: "utf8",
    });

    assert.equal(build.status, 0, `${name} build failed: ${build.stdout}${build.stderr}`.slice(0, 400));

    return dir;
}

async function adapterMode(issuer: Issuer): Promise<void> {
    const handlerPath = buildAdapter();

    // The bundled src/middleware.ts still evaluates at import and needs these.
    process.env.OAUTH_ISSUER = ISSUER;
    process.env.OAUTH_AUDIENCE = AUDIENCE;
    process.env.DATABASE_URL = DATABASE_URL;

    const { xmcpHandler } = createRequire(import.meta.url)(handlerPath) as {
        xmcpHandler: (request: express.Request, response: express.Response) => Promise<void>;
    };
    const { createAuthenticationMiddleware } = await import("../src/auth/authentication");
    const { jwtAccessTokenVerifier, oauthConfiguration } = await import("../src/auth/tokens");
    const { probeDatabase } = await import("../src/database/client");
    const configuration = oauthConfiguration(process.env);
    const verify = jwtAccessTokenVerifier(configuration, createLocalJWKSet({ keys: [issuer.publicJwk] }));

    const app = express();

    app.use(express.json());
    app.post("/bare", (request, response) => {
        void xmcpHandler(request, response);
    });
    app.use("/mcp", createAuthenticationMiddleware(configuration, verify));
    app.all("/mcp", (request, response) => {
        void xmcpHandler(request, response);
    });

    const listener: HttpServer = await new Promise(resolve => {
        const server = app.listen(ADAPTER_PORT, "127.0.0.1", () => resolve(server));
    });
    const url = new URL(`http://127.0.0.1:${ADAPTER_PORT}/mcp`);
    let closed = false;

    try {
        await check("Q7", "adapter mode: built xmcpHandler mounted in-process; official client negotiates and calls", async () => {
            const client = await connectClient(url, await issuer.sign(claims()));

            try {
                const evidence = structured(await client.callTool({ name: "whoami", arguments: {} }));

                assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
                assert.equal((evidence.principal as { subject: string }).subject, "auth0|probe-user");

                return `version=${client.getNegotiatedProtocolVersion()} subject=${(evidence.principal as { subject: string }).subject}`;
            } finally {
                await client.close();
            }
        });

        await check("Q4", "adapter mode: host-owned middleware returns 401/403 before the handler", async () => {
            const missing = await mcpPost(url, toolCall("whoami"));
            const denied = await mcpPost(url, toolCall("database_probe"), {
                authorization: `Bearer ${await issuer.sign(claims({ scope: "workout:read" }))}`,
            });

            assert.equal(missing.status, 401);
            assert.equal(denied.status, 403);
        });

        // No Authorization header at all: if the bundled default-export Express
        // middleware were applied in adapter mode, this would be a 401.
        const bareClient = new Client(
            { name: "wor-23-bare", version: "1.0.0" },
            { versionNegotiation: { mode: { pin: "2026-07-28" } } },
        );
        let bareOutcome: string;

        try {
            await bareClient.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ADAPTER_PORT}/bare`)));

            const tools = (await bareClient.listTools()).tools.map(tool => tool.name).sort();
            const call = await bareClient.callTool({ name: "whoami", arguments: {} });

            bareOutcome = `unauthenticated tools/list succeeded (${tools.join(",")}); tools/call isError=${call.isError ?? false} text=${JSON.stringify(call.content).slice(0, 60)}`;
        } catch (error) {
            bareOutcome = `rejected: ${error instanceof Error ? error.message.slice(0, 100) : String(error)}`;
        } finally {
            await bareClient.close().catch(() => undefined);
        }

        observed("Q2", "adapter mode: xmcpHandler without host auth (is src/middleware.ts default export applied?)", bareOutcome);

        await check("Q6", "adapter mode: app-owned shutdown drains in-flight call and ends the bundle's pool", async () => {
            const writer = await connectClient(url, await issuer.sign(claims({ scope: "workout:read workout:write" })));

            await writer.callTool({ name: "database_probe", arguments: {} });
            await writer.close();

            const sharedKey = Symbol.for("workout-mcp.probe.database");

            const bundled = (globalThis as Record<symbol, unknown>)[sharedKey] as { pool?: unknown } | undefined;

            assert.ok(bundled, "bundle did not register the shared pool");

            const client = await connectClient(url, await issuer.sign(claims()));
            let settled = false;
            const inFlight = client.callTool({ name: "whoami", arguments: { delayMs: 1_500 } }).finally(() => {
                settled = true;
            });

            await new Promise(resolve => setTimeout(resolve, 300));
            assert.equal(settled, false, "call settled before close() began; not in flight");

            const closing = new Promise<void>(resolve => listener.close(() => resolve()));

            listener.closeIdleConnections();

            const result = structured(await inFlight);

            await client.close();
            await closing;
            closed = true;

            const { client: prisma, pool } = probeDatabase();

            assert.equal(pool, bundled.pool, "host did not reach the bundle's pool");
            await prisma.$disconnect();
            await pool.end();

            assert.equal((result.principal as { subject: string }).subject, "auth0|probe-user");
            assert.equal(pool.ended, true);

            return "in-flight call completed after close() began; listener closed; shared pool ended";
        });
    } finally {
        if (!closed) {
            listener.closeAllConnections();
            listener.close();
        }
    }
}

async function q7(): Promise<void> {
    const xmcp = await import("xmcp");
    const exported = Object.keys(xmcp).filter(name => /server|register|handler|request/i.test(name)).sort();

    observed("Q7", "xmcp exports matching server/register/handler/request", exported.join(",") || "none");

    process.env.DATABASE_URL = DATABASE_URL;

    const whoami = await import("../src/tools/whoami");
    const databaseProbe = await import("../src/tools/database_probe");

    await check("Q7", "tool handler module imports and runs in-process (no xmcp build)", async () => {
        const result = await databaseProbe.default();

        assert.equal(result.structuredContent.constructed, true);

        return `database_probe in-process: connected=${result.structuredContent.connected}`;
    });

    try {
        await whoami.default({ delayMs: undefined }, { authInfo: undefined } as never);
        observed("Q7", "whoami in-process without xmcp request context", "ran");
    } catch (error) {
        observed("Q7", "whoami in-process without xmcp request context", `threw: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function main(): Promise<void> {
    const workDir = mkdtempSync(join(tmpdir(), "wor-23-probe-"));
    const issuer = await startIssuer(workDir);
    const servers: RunningServer[] = [];

    try {
        const server = await startXmcp(issuer);
        const deadIssuer = await startXmcp(issuer, { OAUTH_ISSUER: "https://127.0.0.1:39151/" });

        servers.push(server, deadIssuer);

        const readToken = await issuer.sign(claims());

        await q1(server, readToken);
        await q2(server, issuer, deadIssuer);
        await q3(server, issuer);
        await q4(server, issuer);
        await q5(server, issuer);
        await q6(server, issuer, deadIssuer.url.port);
        await adapterMode(issuer);
        await q7();

        const stderrLeak = /node_modules|Error:\s|at .*\(/.test(server.output().split("probe:")[0] ?? "");

        observed("--", "server output contains stack-like text before probe markers", String(stderrLeak));
    } finally {
        for (const running of servers) {
            if (running.child.exitCode === null && running.child.signalCode === null) {
                running.child.kill("SIGKILL");
            }
        }

        issuer.server.close();
        rmSync(workDir, { recursive: true, force: true });
    }

    console.log(failures === 0 ? "RESULT all required checks passed" : `RESULT ${failures} required check(s) failed`);
    process.exitCode = failures === 0 ? 0 : 1;
}

await main();
