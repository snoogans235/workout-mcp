import { createDatabase } from "./index.js";

export type Database = ReturnType<typeof createDatabase>;

// xmcp bundles tool modules into .xmcp/adapter with their own copy of this
// module, while the host imports the source/compiled copy. A process-wide
// symbol lets both reach one pool, so the host can close it at shutdown.
const databaseKey: unique symbol = Symbol.for("workout-mcp.database");

type DatabaseGlobal = typeof globalThis & { [databaseKey]?: Database };

/** Lazily construct the process's single database client and pool. */
export function sharedDatabase(env: NodeJS.ProcessEnv = process.env): Database {
    const shared = globalThis as DatabaseGlobal;
    const existing = shared[databaseKey];

    if (existing) {
        return existing;
    }

    const created = createDatabase(env.DATABASE_URL);

    shared[databaseKey] = created;

    return created;
}

/** End the shared pool if any module created it; otherwise do nothing. */
export async function closeSharedDatabase(): Promise<void> {
    const shared = globalThis as DatabaseGlobal;
    const existing = shared[databaseKey];

    if (!existing) {
        return;
    }

    delete shared[databaseKey];

    await existing.disconnect();
}
