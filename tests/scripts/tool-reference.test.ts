import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test } from "node:test";

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

for (const scenario of ["SIGINT", "SIGTERM", "timeout"] as const) {
    test(`tool reference ${scenario} removes a build descendant that ignores TERM`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "workout-reference-cleanup-"));
        const marker = join(directory, "child.pid");
        await mkdir(join(directory, "scripts"));
        await mkdir(join(directory, "bin"));
        await copyFile("scripts/tool-reference.sh", join(directory, "scripts/tool-reference.sh"));
        await writeFile(join(directory, "resistant.mjs"), [
            "import { writeFileSync } from 'node:fs';",
            "process.on('SIGTERM', () => {});",
            `writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
            "setInterval(() => {}, 1000);",
        ].join("\n"));
        await writeFile(join(directory, "bin/npm"), [
            "#!/usr/bin/env bash",
            'node "$PWD/resistant.mjs" &',
            "wait",
            "",
        ].join("\n"), { mode: 0o755 });
        if (scenario === "timeout") {
            await writeFile(join(directory, "bin/sleep"), [
                "#!/usr/bin/env bash",
                'if [[ "$1" == 120 ]]; then exec /bin/sleep 0.5; fi',
                'exec /bin/sleep "$@"',
                "",
            ].join("\n"), { mode: 0o755 });
        }

        const child = spawn("bash", ["scripts/tool-reference.sh", "check"], {
            cwd: directory,
            env: { ...process.env, PATH: `${join(directory, "bin")}:${process.env.PATH}` },
            stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", resolve);
        });
        let descendant: number | undefined;
        let deadline: ReturnType<typeof setTimeout> | undefined;

        try {
            const readyUntil = Date.now() + 5000;
            while (Date.now() < readyUntil) {
                try {
                    descendant = Number(await readFile(marker, "utf8"));
                    break;
                } catch {
                    await delay(20);
                }
            }
            assert.ok(descendant, "build descendant must start before interruption");
            if (scenario !== "timeout") {
                child.kill(scenario);
            }
            const code = await Promise.race([
                exited,
                new Promise<never>((_resolve, reject) => {
                    deadline = setTimeout(() => reject(new Error("runner cleanup timed out")), 8000);
                }),
            ]);
            assert.equal(code, scenario === "SIGINT" ? 130 : 143);
            const stoppedUntil = Date.now() + 1000;
            while (isRunning(descendant) && Date.now() < stoppedUntil) {
                await delay(20);
            }
            assert.equal(isRunning(descendant), false, "owned TERM-resistant descendant must be removed");
        } finally {
            clearTimeout(deadline);
            if (descendant && isRunning(descendant)) {
                process.kill(descendant, "SIGKILL");
            }
            if (child.exitCode === null) {
                child.kill("SIGKILL");
            }
            await rm(directory, { recursive: true, force: true });
        }
    });
}

// The last render step joins the extracted tools with the build's scope
// manifest (.xmcp/tool-scopes.json). These scenarios run the real runner with
// the build, server, and mcpcontract CLI stubbed, so crafted manifests reach
// that step directly. No database, credentials, or network are involved.

interface PublishedTool {
    readonly name: string;
    readonly description: string;
}

interface ManifestEntry {
    readonly file: string;
    readonly name: string;
    readonly requiredScope: string;
}

interface ReferenceRun {
    readonly code: number | null;
    readonly stderr: string;
    /** docs/tool-reference.md after the run, or undefined when absent. */
    readonly reference: string | undefined;
    readonly serverPid: number;
    /** The runner's workout-tool-reference.* entries left in TMPDIR after it exited. */
    readonly leftoverTemporaryFiles: readonly string[];
}

const previousReference = "# previous reference\n";

const serverStatus: PublishedTool = { name: "server_status", description: "Requires workout:read. Status." };
const whoami: PublishedTool = { name: "whoami", description: "Requires workout:read. Identity." };

function stubManifestEntry(name: string, requiredScope = "workout:read"): ManifestEntry {
    return { file: `src/tools/${name}.ts`, name, requiredScope };
}

async function runReferenceScript(mode: "generate" | "check", setup: {
    readonly published: readonly PublishedTool[];
    /** Omit to leave .xmcp/tool-scopes.json missing. */
    readonly manifest?: readonly ManifestEntry[];
    readonly existingReference?: string;
}): Promise<ReferenceRun> {
    const directory = await mkdtemp(join(tmpdir(), "workout-reference-scopes-"));
    try {
        await Promise.all(["scripts", "bin", "docs", ".xmcp", "node_modules/.bin", "tmp"]
            .map(path => mkdir(join(directory, path), { recursive: true })));
        await copyFile("scripts/tool-reference.sh", join(directory, "scripts/tool-reference.sh"));
        await symlink(resolve("node_modules/tsx"), join(directory, "node_modules/tsx"));
        // Build: a no-op; the crafted manifest stands in for its output.
        await writeFile(join(directory, "bin/npm"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
        await writeFile(join(directory, "scripts/tool-reference-server.ts"), [
            "import { writeFileSync } from 'node:fs';",
            "writeFileSync('server.pid', String(process.pid));",
            "console.log(JSON.stringify({ event: 'startup', port: 39851 }));",
            "setInterval(() => {}, 1000);",
        ].join("\n"));
        await writeFile(join(directory, "published.json"), JSON.stringify({
            tools: setup.published.map(tool => ({
                ...tool,
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
                annotations: { readOnlyHint: true },
            })),
        }));
        // mcpcontract: dump returns the crafted tools, validate passes, and
        // document renders a placeholder the runner appends to.
        await writeFile(join(directory, "node_modules/.bin/mcpcontract"), [
            "#!/usr/bin/env bash",
            "command=\"$1\"; output=",
            "while [[ $# -gt 0 ]]; do if [[ \"$1\" == --output ]]; then output=\"$2\"; fi; shift; done",
            "case \"$command\" in",
            "  dump) cp published.json \"$output\" ;;",
            "  document) printf '# stub reference\\n' > \"$output\" ;;",
            "esac",
            "",
        ].join("\n"), { mode: 0o755 });
        if (setup.manifest !== undefined) {
            await writeFile(join(directory, ".xmcp/tool-scopes.json"), JSON.stringify({ tools: setup.manifest }));
        }
        if (setup.existingReference !== undefined) {
            await writeFile(join(directory, "docs/tool-reference.md"), setup.existingReference);
        }

        const child = spawn("bash", ["scripts/tool-reference.sh", mode], {
            cwd: directory,
            env: {
                ...process.env,
                PATH: `${join(directory, "bin")}:${process.env.PATH}`,
                TMPDIR: join(directory, "tmp"),
                TOOL_REFERENCE_PORT: "39851",
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk; });
        child.stdout.resume();
        const code = await new Promise<number | null>((resolveExit, reject) => {
            child.once("error", reject);
            child.once("exit", resolveExit);
        });

        const serverPid = Number(await readFile(join(directory, "server.pid"), "utf8"));
        const reference = await readFile(join(directory, "docs/tool-reference.md"), "utf8").catch(() => undefined);
        const leftoverTemporaryFiles = (await readdir(join(directory, "tmp"))).filter(name => name.startsWith("workout-tool-reference."));
        if (isRunning(serverPid)) {
            process.kill(serverPid, "SIGKILL");
            return { code, stderr, reference, serverPid: -serverPid, leftoverTemporaryFiles };
        }
        return { code, stderr, reference, serverPid, leftoverTemporaryFiles };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

function expectCleanExit(run: ReferenceRun): void {
    assert.ok(run.serverPid > 0, "the reference server must be stopped when the runner exits");
    assert.deepEqual(run.leftoverTemporaryFiles, [], "temporary extraction files must be removed");
}

// Each scenario owns its directory and its stub server binds no port.
describe("tool reference required scopes", { concurrency: true }, () => {
    test("renders each tool's scope from the build manifest, not from its description, in name order", async () => {
        // Published out of order and with a description naming another scope.
        const run = await runReferenceScript("generate", {
            published: [whoami, serverStatus],
            manifest: [stubManifestEntry("server_status"), stubManifestEntry("whoami", "workout:write")],
        });

        assert.equal(run.code, 0, run.stderr);
        assert.match(run.reference ?? "", /\| `server_status` \| `workout:read` \|\n\| `whoami` \| `workout:write` \|/);
        const appendix = JSON.parse(/```json\n([\s\S]*)\n```/.exec(run.reference ?? "")?.[1] ?? "null") as
            { name: string; requiredScope: string }[];
        assert.deepEqual(appendix.map(({ name, requiredScope }) => ({ name, requiredScope })), [
            { name: "server_status", requiredScope: "workout:read" },
            { name: "whoami", requiredScope: "workout:write" },
        ]);
        expectCleanExit(run);
    });

    test("fails without changing the reference when the scope manifest is missing", async () => {
        const run = await runReferenceScript("generate", {
            published: [serverStatus, whoami],
            existingReference: previousReference,
        });

        assert.notEqual(run.code, 0);
        assert.match(run.stderr, /tool-scopes\.json/);
        assert.equal(run.reference, previousReference);
        expectCleanExit(run);
    });

    test("check fails when the manifest declares a tool the server no longer publishes", async () => {
        const run = await runReferenceScript("check", {
            published: [serverStatus],
            manifest: [stubManifestEntry("server_status"), stubManifestEntry("whoami")],
            existingReference: previousReference,
        });

        assert.equal(run.code, 1);
        assert.match(run.stderr, /does not match the published tools/);
        assert.match(run.stderr, /Declared but not published: whoami/);
        assert.equal(run.reference, previousReference);
        expectCleanExit(run);
    });

    test("does not generate a reference when a published tool has no declared scope", async () => {
        const run = await runReferenceScript("generate", {
            published: [serverStatus, whoami],
            manifest: [stubManifestEntry("server_status")],
            existingReference: previousReference,
        });

        assert.equal(run.code, 1);
        assert.match(run.stderr, /Published without a scope: whoami/);
        assert.equal(run.reference, previousReference);
        expectCleanExit(run);
    });

    test("rejects a manifest that lists the same tool twice", async () => {
        const run = await runReferenceScript("generate", {
            published: [serverStatus, whoami],
            manifest: [stubManifestEntry("server_status"), stubManifestEntry("whoami"), stubManifestEntry("whoami", "workout:write")],
            existingReference: previousReference,
        });

        assert.equal(run.code, 1);
        assert.match(run.stderr, /lists whoami more than once/);
        assert.equal(run.reference, previousReference);
        expectCleanExit(run);
    });
});
