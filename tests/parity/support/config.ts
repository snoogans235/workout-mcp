import { readFileSync } from "node:fs";

/**
 * Parity-suite settings, read only from the environment so a different server
 * can be judged without editing tests. See tests/parity/README.md.
 */
export interface ParityConfiguration {
    /** Shell command that starts the target in the foreground; receives the target environment. */
    readonly command: string;
    /** Working directory for the command. */
    readonly cwd: string;
    /** Migrated, disposable database for authenticated user resolution, or undefined. */
    readonly databaseUrl: string | undefined;
    /** Version server_status must report. */
    readonly expectedVersion: string;
    readonly startupTimeoutMs: number;
    /** Inclusive loopback port range for targets (PARITY_PORT_RANGE=first-last); OS-assigned when undefined. */
    readonly portRange: { readonly first: number; readonly last: number } | undefined;
}

const projectRoot = new URL("../../../", import.meta.url);

export const DEFAULT_COMMAND = "exec node --enable-source-maps --import tsx src/index.ts";

function packageVersion(): string {
    const parsed: unknown = JSON.parse(readFileSync(new URL("package.json", projectRoot), "utf8"));
    if (!parsed || typeof parsed !== "object" || !("version" in parsed) || typeof parsed.version !== "string") {
        throw new Error("package.json has no version; set PARITY_EXPECTED_VERSION.");
    }
    return parsed.version;
}

function readConfiguration(env: NodeJS.ProcessEnv): ParityConfiguration {
    const databaseUrl = env.PARITY_DATABASE_URL || undefined;
    if (env.PARITY_REQUIRE_DATABASE === "1" && !databaseUrl) {
        throw new Error("PARITY_REQUIRE_DATABASE=1 requires PARITY_DATABASE_URL; database-backed cases must not be skipped.");
    }
    const timeout = Number(env.PARITY_STARTUP_TIMEOUT_MS ?? "20000");
    if (!Number.isInteger(timeout) || timeout <= 0) throw new Error("PARITY_STARTUP_TIMEOUT_MS must be a positive integer.");
    let portRange: ParityConfiguration["portRange"];
    if (env.PARITY_PORT_RANGE) {
        const match = env.PARITY_PORT_RANGE.match(/^(\d{1,5})-(\d{1,5})$/);
        const [first, last] = match ? [Number(match[1]), Number(match[2])] : [0, -1];
        if (first < 1024 || last > 65535 || first > last) throw new Error("PARITY_PORT_RANGE must be FIRST-LAST within 1024-65535.");
        portRange = Object.freeze({ first, last });
    }
    return Object.freeze({
        command: env.PARITY_SERVER_COMMAND || DEFAULT_COMMAND,
        cwd: env.PARITY_SERVER_CWD || new URL(".", projectRoot).pathname,
        databaseUrl,
        expectedVersion: env.PARITY_EXPECTED_VERSION || packageVersion(),
        startupTimeoutMs: timeout,
        portRange,
    });
}

export const parity = readConfiguration(process.env);

/**
 * Node test `skip` value for cases whose success path resolves a local user.
 * Reported as SKIP (never as a pass) when no database is configured.
 */
export const requiresDatabase: string | false = parity.databaseUrl
    ? false
    : "needs PARITY_DATABASE_URL: authenticated success paths resolve the caller's local user in PostgreSQL";
