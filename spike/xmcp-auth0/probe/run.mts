/**
 * WOR-29 probe runner: @xmcp-dev/auth0 against the development Auth0 tenant.
 *
 * Obtains real tokens (password-realm for two test users, client credentials
 * for the application), runs the built xmcp server (dist/http.js) on loopback
 * port 39210, and records each WOR-20 decision-5 claim with a real request.
 * Two further server runs simulate provider outages by redirecting Auth0
 * requests to an unreachable loopback port (39299) inside the server process;
 * the tenant itself is never changed. The current Workout server is composed
 * in-process on port 39220 for the "impact to watch" comparison.
 *
 * Every printed line passes through redact(). The exit code is non-zero when
 * the run cannot complete or an observation differs from the recorded finding
 * (EXPECT lines), so a rerun detects drift in the plugin or the tenant.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

import { callTool, postMcp, toolOutcome, type HttpObservation, type ToolOutcome } from "./mcp-http.mjs";
import { currentServerAvailable, startCurrentServer } from "./current-server.mjs";
import { loadSettings, redact, type ProbeSettings } from "./secrets.mjs";
import {
    clientCredentialsToken,
    passwordRealmToken,
    summarizeClaims,
    tamperSignature,
    unsignedCopy,
    type TokenResult,
} from "./tokens.mjs";

const PROBE_DIR = fileURLToPath(new URL("..", import.meta.url));
const XMCP_PORT = 39210;
const XMCP_ORIGIN = `http://127.0.0.1:${XMCP_PORT}`;
const MCP_URL = new URL(`${XMCP_ORIGIN}/mcp`);
const WORKOUT_SCOPES = "workout:read workout:write";

type OutageMode = "none" | "management" | "auth0";
type Principal = "allowed" | "denied" | "application";

const TOOLS = ["whoami", "server_status", "ping"] as const;

let mismatches = 0;

function say(line: string): void {
    console.log(redact(line));
}

function expectThat(label: string, condition: boolean, observed: string): void {
    if (condition) {
        say(`EXPECT ok       ${label} -- ${observed}`);
        return;
    }

    mismatches += 1;
    say(`EXPECT MISMATCH ${label} -- ${observed}`);
}

// ---------------------------------------------------------------- xmcp server

interface RunningServer {
    readonly child: ChildProcess;
    readonly output: () => string;
    stop(): Promise<void>;
}

function portInUse(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = connect(port, "127.0.0.1");

        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", () => {
            resolve(false);
        });
    });
}

/** The domain form the plugin documents: host name only, no scheme or trailing slash. */
function normalizedDomain(domain: string): string {
    return domain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

async function startXmcp(
    settings: ProbeSettings,
    outage: OutageMode,
    domain = normalizedDomain(settings.server.domain),
): Promise<RunningServer> {
    if (await portInUse(XMCP_PORT)) {
        throw new Error(`Port ${XMCP_PORT} is already in use.`);
    }

    if (await portInUse(39299)) {
        throw new Error("Port 39299 must stay unbound so simulated outages are unreachable.");
    }

    let output = "";

    const child = spawn(process.execPath, ["dist/http.js"], {
        cwd: PROBE_DIR,
        env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            XMCP_TELEMETRY_DISABLED: "true",
            XMCP_AUTH0_DOMAIN: domain,
            XMCP_AUTH0_AUDIENCE: settings.server.audience,
            // The plugin only checks that baseURL is present; it points at the
            // probe's own listener rather than the .env value.
            XMCP_AUTH0_BASE_URL: XMCP_ORIGIN,
            XMCP_AUTH0_CLIENT_ID: settings.server.clientId,
            XMCP_AUTH0_CLIENT_SECRET: settings.server.clientSecret,
            ...(outage === "none" ? {} : { PROBE_OUTAGE: outage }),
        },
        stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.on("data", chunk => {
        output += String(chunk);
    });
    child.stderr?.on("data", chunk => {
        output += String(chunk);
    });

    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`xmcp server exited early with code ${child.exitCode}.`);
        }

        try {
            const response = await fetch(`${XMCP_ORIGIN}/__probe/outbound`);

            if (response.ok) {
                break;
            }
        } catch {
            // Not listening yet.
        }

        await new Promise(resolve => {
            setTimeout(resolve, 100);
        });
    }

    return {
        child,
        output: () => output,
        async stop() {
            if (child.exitCode !== null) {
                return;
            }

            const exited = new Promise(resolve => {
                child.once("exit", resolve);
            });

            child.kill("SIGTERM");
            await exited;
        },
    };
}

async function outbound(): Promise<string[]> {
    const response = await fetch(`${XMCP_ORIGIN}/__probe/outbound`);
    const body = (await response.json()) as { events: string[] };

    return body.events;
}

async function measured<T>(action: () => Promise<T>): Promise<{ result: T; events: string[] }> {
    const before = (await outbound()).length;
    const result = await action();
    const after = await outbound();

    return { result, events: after.slice(before) };
}

/** Requests in a category; "completed" skips attempts answered 429 and retried by the SDK. */
function countOf(events: readonly string[], category: string, which: "all" | "completed" = "all"): number {
    return events.filter(event => {
        const [name, outcome] = event.split(" -> ");

        return name?.endsWith(category) && (which === "all" || outcome !== "429");
    }).length;
}

function describeEvents(events: readonly string[]): string {
    if (events.length === 0) {
        return "no outbound requests";
    }

    const counts = new Map<string, number>();

    for (const event of events) {
        counts.set(event, (counts.get(event) ?? 0) + 1);
    }

    return [...counts].map(([event, count]) => `${event} x${count}`).join(", ");
}

/** Plugin log lines reduced to their fixed prefix; error objects are never printed. */
function pluginLogSummary(output: string): string {
    const prefixes = output
        .split("\n")
        .filter(line => line.startsWith("[Auth0]"))
        .map(line => line.split(":")[0] ?? "");

    return prefixes.length === 0 ? "none" : [...new Set(prefixes)].join(" | ");
}

function describeHttp(observation: HttpObservation): string {
    const body = typeof observation.body === "string" ? observation.body : JSON.stringify(observation.body);

    return `HTTP ${observation.status}; WWW-Authenticate: ${observation.wwwAuthenticate ?? "(none)"}; body: ${body}`;
}

// ---------------------------------------------------------------- main

interface MatrixRow {
    readonly principal: Principal;
    readonly tool: string;
    readonly status: number;
    readonly outcome: ToolOutcome;
    readonly text: string;
    readonly events: readonly string[];
}

const EXPECTED_MATRIX: Record<Principal, Record<(typeof TOOLS)[number], ToolOutcome>> = {
    allowed: { whoami: "allowed", server_status: "allowed", ping: "allowed" },
    denied: { whoami: "denied", server_status: "allowed", ping: "allowed" },
    application: { whoami: "denied", server_status: "denied", ping: "allowed" },
};

function requireToken(result: TokenResult): string {
    if (result.token === null) {
        throw new Error(`Token request "${result.label}" failed: HTTP ${result.status} ${result.error ?? ""}`);
    }

    return result.token;
}

async function main(): Promise<void> {
    const settings = loadSettings();

    say("== Tokens (real requests to the development tenant)");

    const tokenResults = {
        allowed: await passwordRealmToken(settings, "password-realm whoami-allowed scope=workout:read workout:write", "allowed", WORKOUT_SCOPES),
        denied: await passwordRealmToken(settings, "password-realm whoami-denied scope=workout:read workout:write", "denied", WORKOUT_SCOPES),
        allowedUnscoped: await passwordRealmToken(settings, "password-realm whoami-allowed (no scope parameter)", "allowed", null),
        deniedToolScope: await passwordRealmToken(settings, "password-realm whoami-denied scope=workout:read workout:write tool:whoami", "denied", `${WORKOUT_SCOPES} tool:whoami`),
        application: await clientCredentialsToken(settings, "client_credentials (WOR-19 auth0Client*, scope=auth0Scope)"),
    };

    for (const result of Object.values(tokenResults)) {
        const token = requireToken(result);
        const claims = summarizeClaims(token, settings.tokens.audience);

        say(`TOKEN ${result.label}: HTTP ${result.status}; alg=${claims.algorithm}; sub kind=${claims.subjectKind}; `
            + `aud matches API=${claims.audienceMatches}; scope=[${claims.scopes.join(" ")}]; permissions claim=${claims.permissionsClaim}`);
    }

    const tokens = {
        allowed: requireToken(tokenResults.allowed),
        denied: requireToken(tokenResults.denied),
        allowedUnscoped: requireToken(tokenResults.allowedUnscoped),
        deniedToolScope: requireToken(tokenResults.deniedToolScope),
        application: requireToken(tokenResults.application),
    };

    // ------------------------------------------------------------ configured domain

    const configuredDomain = settings.server.domain;
    const domainNeedsNormalizing = configuredDomain !== normalizedDomain(configuredDomain);

    say("");
    say(`== Run 0: XMCP_AUTH0_DOMAIN exactly as configured (differs from the documented host-only form: ${domainNeedsNormalizing})`);

    if (domainNeedsNormalizing) {
        const asConfigured = await startXmcp(settings, "none", configuredDomain);

        try {
            const call = await measured(() => callTool(MCP_URL, tokens.allowed, "ping"));
            const { outcome } = toolOutcome(call.result);

            say(`CONFIG ping (allowed user) with the configured domain: ${describeHttp(call.result)}; classified ${outcome}; outbound: ${describeEvents(call.events)}`);
            say(`SERVER LOG plugin lines (prefix only): ${pluginLogSummary(asConfigured.output())}`);
            expectThat(
                "configured domain with trailing slash: Management token request path doubles its slash and every tool call fails closed",
                outcome === "denied" && call.events.some(event => event.includes("(double-slash)")),
                `${outcome}; ${describeEvents(call.events)}`,
            );
        } finally {
            await asConfigured.stop();
        }

        say("NOTE later runs pass the domain without scheme or trailing slash, as the plugin README shows.");
    }

    // ------------------------------------------------------------ normal run

    say("");
    say(`== xmcp + @xmcp-dev/auth0 server, normal run (${XMCP_ORIGIN})`);

    const server = await startXmcp(settings, "none");
    const matrix: MatrixRow[] = [];

    try {
        const startup = await outbound();

        say(`OUTBOUND at startup: ${describeEvents(startup)}`);

        // Claim 6: relative resource_metadata.
        const anonymous = await measured(() => postMcp(MCP_URL, null, { method: "tools/list" }));

        say(`CLAIM6 no token: ${describeHttp(anonymous.result)}`);
        expectThat(
            "claim 6 relative resource_metadata",
            anonymous.result.status === 401
                && anonymous.result.wwwAuthenticate === 'Bearer resource_metadata="/.well-known/oauth-protected-resource"',
            `status ${anonymous.result.status}`,
        );

        const metadataResponse = await fetch(`${XMCP_ORIGIN}/.well-known/oauth-protected-resource`);
        const metadata = (await metadataResponse.json()) as Record<string, unknown>;

        say(`CLAIM6 metadata: HTTP ${metadataResponse.status}; keys=[${Object.keys(metadata).join(", ")}]; `
            + `resource equals audience=${metadata.resource === settings.server.audience}; `
            + `scopes_supported=${JSON.stringify(metadata.scopes_supported)}`);

        // Claim 5: verifier messages reach clients in error_description.
        const badTokens: [string, string][] = [
            ["malformed (not a JWT)", "not-a-jwt"],
            ["real token, signature altered", tamperSignature(tokens.allowed)],
            ["real payload, alg none", unsignedCopy(tokens.allowed)],
        ];

        for (const [label, badToken] of badTokens) {
            const observation = await postMcp(MCP_URL, badToken, { method: "tools/list" });

            say(`CLAIM5 ${label}: ${describeHttp(observation)}`);
        }

        // Claim 1 (non-tool requests): tools/list.
        const list = await measured(() => postMcp(MCP_URL, tokens.allowed, { method: "tools/list" }));
        const listed = ((list.result.body as { result?: { tools?: { name: string }[] } })?.result?.tools ?? []).map(tool => tool.name);

        say(`CLAIM1 tools/list (allowed user): HTTP ${list.result.status}; tools=[${listed.join(", ")}]; outbound: ${describeEvents(list.events)}`);

        const deniedList = await postMcp(MCP_URL, tokens.denied, { method: "tools/list" });
        const deniedListed = ((deniedList.body as { result?: { tools?: { name: string }[] } })?.result?.tools ?? []).map(tool => tool.name);

        say(`OBSERVED tools/list (denied user): HTTP ${deniedList.status}; tools=[${deniedListed.join(", ")}] (listing is not filtered by permission)`);

        // Expected matrix.
        const principals: [Principal, string][] = [
            ["allowed", tokens.allowed],
            ["denied", tokens.denied],
            ["application", tokens.application],
        ];

        for (const [principal, token] of principals) {
            for (const tool of TOOLS) {
                const call = await measured(() => callTool(MCP_URL, token, tool));
                const { outcome, text } = toolOutcome(call.result);

                matrix.push({ principal, tool, status: call.result.status, outcome, text, events: call.events });
                say(`MATRIX ${principal} -> ${tool}: HTTP ${call.result.status}; ${outcome}; text=${text}; outbound: ${describeEvents(call.events)}`);
                expectThat(
                    `matrix ${principal} ${tool}`,
                    outcome === EXPECTED_MATRIX[principal][tool] && call.result.status === 200,
                    `expected ${EXPECTED_MATRIX[principal][tool]}, observed ${outcome} (HTTP ${call.result.status})`,
                );
            }
        }

        // Claim 1: per-call Management API counts, from the matrix.
        for (const tool of TOOLS) {
            const rows = matrix.filter(row => row.tool === tool);
            const counts = rows.map(row => `${row.principal}: ${describeEvents(row.events)}`);

            say(`CLAIM1 ${tool} per call -> ${counts.join(" ; ")}`);
        }

        const steady = matrix.slice(1);

        expectThat(
            "claim 1 ping = 1 resource_servers.get, 0 user lookups per call",
            steady.filter(row => row.tool === "ping").every(row =>
                countOf(row.events, "management:resource_servers.get", "completed") === 1
                && countOf(row.events, "management:users.permissions.list") === 0),
            "see CLAIM1 ping",
        );
        expectThat(
            "claim 1 whoami/server_status = 1 resource_servers.get + 1 users.permissions.list per call",
            steady.filter(row => row.tool !== "ping").every(row =>
                countOf(row.events, "management:resource_servers.get", "completed") === 1
                && countOf(row.events, "management:users.permissions.list", "completed") === 1),
            "see CLAIM1 whoami/server_status",
        );

        const tokenFetches = matrix.reduce((total, row) => total + countOf(row.events, "oauth:token"), 0);

        const rateLimited = matrix.reduce((total, row) => total + row.events.filter(event => event.endsWith(" -> 429")).length, 0);

        say(`CLAIM1 Management API token (client credentials) requests across ${matrix.length} tool calls: ${tokenFetches}`);
        say(`CLAIM1 Management API requests answered 429 (rate limited) and retried across ${matrix.length} tool calls: ${rateLimited}`);

        // Claim 2: open access for tools without a defined permission.
        const pingRows = matrix.filter(row => row.tool === "ping");

        expectThat(
            "claim 2 ping (no tool:ping defined) open to every authenticated principal",
            pingRows.every(row => row.outcome === "allowed"),
            pingRows.map(row => `${row.principal}=${row.outcome}`).join(", "),
        );

        // Claim 3: denial as HTTP 200 text result.
        const denials = matrix.filter(row => row.outcome === "denied");

        expectThat(
            "claim 3 denials are HTTP 200 text results without isError",
            denials.length > 0 && denials.every(row => row.status === 200),
            denials.map(row => `${row.principal}/${row.tool} HTTP ${row.status}`).join(", "),
        );

        const deniedRaw = await callTool(MCP_URL, tokens.denied, "whoami");

        say(`CLAIM3 raw denial (denied user -> whoami): ${describeHttp(deniedRaw)}`);

        // Claim 7: token scopes ignored for authorization.
        const unscoped = await callTool(MCP_URL, tokens.allowedUnscoped, "whoami");
        const unscopedOutcome = toolOutcome(unscoped);

        say(`CLAIM7 allowed user, token with no scopes -> whoami: HTTP ${unscoped.status}; ${unscopedOutcome.outcome}; text=${unscopedOutcome.text}`);
        expectThat("claim 7 unscoped token still allowed whoami", unscopedOutcome.outcome === "allowed", unscopedOutcome.outcome);

        const toolScoped = await callTool(MCP_URL, tokens.deniedToolScope, "whoami");
        const toolScopedOutcome = toolOutcome(toolScoped);

        say(`CLAIM7 denied user, token scope includes tool:whoami -> whoami: HTTP ${toolScoped.status}; ${toolScopedOutcome.outcome}; text=${toolScopedOutcome.text}`);
        expectThat("claim 7 tool:whoami scope in token does not grant whoami", toolScopedOutcome.outcome === "denied", toolScopedOutcome.outcome);

        say(`SERVER LOG plugin lines (prefix only): ${pluginLogSummary(server.output())}`);
    } finally {
        await server.stop();
    }

    // ------------------------------------------------------------ outage runs

    say("");
    say("== Outage run A: Management API and its token endpoint unreachable (PROBE_OUTAGE=management)");

    const managementOutage = await startXmcp(settings, "management");

    try {
        const list = await measured(() => postMcp(MCP_URL, tokens.allowed, { method: "tools/list" }));

        say(`CLAIM4 tools/list (allowed user): HTTP ${list.result.status}; outbound: ${describeEvents(list.events)}`);

        for (const tool of ["ping", "whoami"] as const) {
            const call = await measured(() => callTool(MCP_URL, tokens.allowed, tool));
            const { outcome } = toolOutcome(call.result);

            say(`CLAIM4 ${tool} (allowed user): ${describeHttp(call.result)}; classified ${outcome}; outbound: ${describeEvents(call.events)}`);
            expectThat(
                `claim 4 management outage -> ${tool} is HTTP 200 denial text, not 401`,
                call.result.status === 200 && outcome === "denied",
                `HTTP ${call.result.status}, ${outcome}`,
            );
        }

        say(`SERVER LOG plugin lines (prefix only): ${pluginLogSummary(managementOutage.output())}`);
    } finally {
        await managementOutage.stop();
    }

    say("");
    say("== Outage run B: every Auth0 request unreachable, including discovery and JWKS (PROBE_OUTAGE=auth0)");

    const auth0Outage = await startXmcp(settings, "auth0");

    try {
        for (const method of ["tools/list", "ping"] as const) {
            const call = await measured(() => method === "ping"
                ? callTool(MCP_URL, tokens.allowed, "ping")
                : postMcp(MCP_URL, tokens.allowed, { method: "tools/list" }));

            say(`CLAIM4 ${method} (allowed user, valid token): ${describeHttp(call.result)}; outbound: ${describeEvents(call.events)}`);
            expectThat(
                `claim 4 auth0 outage -> ${method} is 401 invalid_token`,
                call.result.status === 401,
                `HTTP ${call.result.status}`,
            );
        }

        say(`SERVER LOG plugin lines (prefix only): ${pluginLogSummary(auth0Outage.output())}`);
    } finally {
        await auth0Outage.stop();
    }

    // ------------------------------------------------------------ claim 8

    say("");
    say("== Claim 8: offline key injection");

    const typesFile = fileURLToPath(new URL("../node_modules/@xmcp-dev/auth0/dist/types.d.ts", import.meta.url));
    const typesSource = readFileSync(typesFile, "utf8");
    const configBlock = /export interface Config \{([^}]*)\}/.exec(typesSource)?.[1] ?? "";
    const configKeys = [...configBlock.matchAll(/^\s*(\w+)\??:/gm)].map(match => match[1]);
    const jwtSource = readFileSync(fileURLToPath(new URL("../node_modules/@xmcp-dev/auth0/dist/jwt.js", import.meta.url)), "utf8");
    const verifierOptions = /new ApiClient\(\{([^}]*)\}\)/.exec(jwtSource)?.[1]?.replace(/\s+/g, " ").trim() ?? "";

    say(`CLAIM8 auth0Provider Config keys: [${configKeys.join(", ")}]`);
    say(`CLAIM8 verifier constructs ApiClient({ ${verifierOptions} })`);
    expectThat(
        "claim 8 no key, JWKS or fetch option on auth0Provider",
        !configKeys.some(key => /jwk|key|fetch|verif/i.test(key ?? "")),
        `keys=${configKeys.join(",")}`,
    );

    // ------------------------------------------------------------ current server

    say("");
    say("== Impact to watch: current Workout server with the same tokens (root src/, in-process, port 39220)");

    if (!currentServerAvailable()) {
        say("BLOCKED current-server comparison: root node_modules is not installed (run `npm ci` at the repository root).");
    } else {
        const current = await startCurrentServer(settings.currentServer.issuer, settings.currentServer.audience);

        try {
            const metadataResponse = await fetch(current.metadataUrl);
            const metadata = (await metadataResponse.json()) as Record<string, unknown>;

            say(`CURRENT metadata: HTTP ${metadataResponse.status}; scopes_supported=${JSON.stringify(metadata.scopes_supported)}`);
            expectThat(
                "current server scopes_supported stays the fixed workout list",
                JSON.stringify(metadata.scopes_supported) === JSON.stringify(["workout:read", "workout:write"]),
                JSON.stringify(metadata.scopes_supported),
            );

            const currentCases: [string, string, ToolOutcome | "forbidden"][] = [
                ["allowed", tokens.allowed, "allowed"],
                ["denied", tokens.denied, "allowed"],
                ["denied+tool:whoami scope", tokens.deniedToolScope, "allowed"],
                ["application", tokens.application, "allowed"],
                ["allowed, no scopes", tokens.allowedUnscoped, "forbidden"],
            ];

            for (const [label, token, expected] of currentCases) {
                for (const tool of ["whoami", "server_status"] as const) {
                    const call = await callTool(current.url, token, tool);
                    const observedOutcome = call.status === 403 ? "forbidden" : toolOutcome(call).outcome;
                    const detail = call.status === 403 ? describeHttp(call) : `HTTP ${call.status}; ${observedOutcome}`;

                    say(`CURRENT ${label} -> ${tool}: ${detail}`);
                    expectThat(`current server ${label} ${tool}`, observedOutcome === expected, `expected ${expected}, observed ${observedOutcome}`);
                }
            }
        } finally {
            await current.close();
        }
    }

    say("");
    say(mismatches === 0
        ? "RESULT probe completed; every observation matches the recorded findings"
        : `RESULT probe completed with ${mismatches} observation(s) differing from the recorded findings`);

    process.exitCode = mismatches === 0 ? 0 : 1;
}

main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);

    console.log(redact(`RESULT probe could not complete: ${message}`));
    process.exitCode = 2;
});
