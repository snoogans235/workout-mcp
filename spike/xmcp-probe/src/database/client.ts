import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

import { PrismaClient } from "../generated/prisma/client";

export interface ProbeDatabase {
    readonly client: PrismaClient;
    readonly pool: Pool;
}

// xmcp bundles this module into its own build output. When a host process
// also imports it (adapter mode, tests), each copy has separate module state,
// so the singleton lives on a process-wide symbol instead of a module variable.
const databaseKey = Symbol.for("workout-mcp.probe.database");

type DatabaseGlobal = typeof globalThis & { [databaseKey]?: ProbeDatabase };

/**
 * Lazily construct one pool per process, mirroring src/database/index.ts.
 * Shutdown instrumentation prints markers so the probe can observe whether a
 * signal handler gets to close the pool before xmcp exits the process.
 */
export function probeDatabase(): ProbeDatabase {
    const shared = globalThis as DatabaseGlobal;
    const existing = shared[databaseKey];

    if (existing) {
        return existing;
    }

    const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 2_000,
    });
    const client = new PrismaClient({ adapter: new PrismaPg(pool) });
    const created: ProbeDatabase = { client, pool };

    const closePool = async (signal: string) => {
        console.log(`probe:pool_close_started ${signal}`);

        try {
            await client.$disconnect();
        } finally {
            await pool.end();
            console.log("probe:pool_close_finished");
        }
    };

    process.once("SIGTERM", () => {
        void closePool("SIGTERM");
    });
    process.once("SIGINT", () => {
        void closePool("SIGINT");
    });
    process.once("exit", code => {
        console.log(`probe:exit code=${code} poolEnded=${pool.ended}`);
    });

    shared[databaseKey] = created;

    return created;
}
