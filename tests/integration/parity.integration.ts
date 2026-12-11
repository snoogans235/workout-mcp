import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The integration runner gives this file its own generated, migrated database in
// DATABASE_URL. Run the black-box parity suite against the default target with
// that database, and require the database-backed cases instead of skipping them.
test("the black-box parity suite passes against the current server with an isolated database", async () => {
    const databaseUrl = process.env.DATABASE_URL;
    assert.ok(databaseUrl, "the integration runner supplies DATABASE_URL");
    const env: NodeJS.ProcessEnv = { ...process.env, PARITY_DATABASE_URL: databaseUrl, PARITY_REQUIRE_DATABASE: "1" };
    // Inherited, this makes the nested runner silently skip every file.
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "tests/parity/*.parity.ts"], {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });

    const code = await new Promise<number | null>(resolve => child.once("close", resolve));

    process.stdout.write(output);
    // PARITY_REQUIRE_DATABASE=1 makes the suite fail, not skip, without a database.
    assert.equal(code, 0, "parity suite failed; see its output above");
    const passed = Number(output.match(/^ℹ pass (\d+)$/m)?.[1] ?? 0);
    assert.ok(passed > 0, "the parity suite actually ran its cases");
});
