import assert from "node:assert/strict";
import { test } from "node:test";
import { closeSharedDatabase, sharedDatabase } from "../../src/database/shared.js";

const unreachable = { DATABASE_URL: "postgresql://user@127.0.0.1:1/unreachable" };

test("closing without a shared database does nothing", async () => {
    await closeSharedDatabase();
    await closeSharedDatabase();
});

test("one process-wide database is shared through a global symbol and closed once", async () => {
    const first = sharedDatabase(unreachable);

    try {
        assert.equal(sharedDatabase(unreachable), first);

        // The xmcp bundle's own copy of the module reaches the same instance.
        assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for("workout-mcp.database")], first);
    } finally {
        await closeSharedDatabase();
    }

    assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for("workout-mcp.database")], undefined);

    const second = sharedDatabase(unreachable);

    try {
        assert.notEqual(second, first);
    } finally {
        await closeSharedDatabase();
    }
});

test("requires explicit configuration when first constructed", () => {
    assert.throws(() => sharedDatabase({}), /Set DATABASE_URL/);
});
