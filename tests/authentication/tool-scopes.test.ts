import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import { declaredToolScope, scopedTool } from "../../src/authentication/context.js";
import {
    describeToolModule,
    requireToolScopes,
    ToolScopeDeclarationError,
    toolScopes,
} from "../../src/authentication/tool-scopes.js";
import { createLogger } from "../../src/diagnostics/logger.js";
import { startServer } from "../../src/host/listener.js";
import { loadToolScopes, loadXmcpHandler, type McpHandler } from "../../src/host/xmcp-adapter.js";
import { authenticationFixture, fixtureMetadataUrl } from "../support/authentication.js";

const contextModule = pathToFileURL(join(import.meta.dirname, "../../src/authentication/context.ts")).href;
const temporaryDirectories: string[] = [];

after(async () => {
    for (const directory of temporaryDirectories) {
        await rm(directory, { recursive: true, force: true });
    }
});

function toolModule(overrides: Record<string, unknown> = {}) {
    return {
        metadata: { name: "fixture_tool", description: "Requires workout:read. Do a fixture thing." },
        default: scopedTool("workout:read", () => ({ content: [] })),
        ...overrides,
    };
}

describe("tool scope declarations", () => {
    test("a scopedTool default export declares a supported scope", () => {
        assert.deepEqual(describeToolModule("src/tools/fixture.ts", toolModule()), {
            file: "src/tools/fixture.ts",
            name: "fixture_tool",
            requiredScope: "workout:read",
        });

        const writer = toolModule({
            metadata: { name: "fixture_writer", description: "Requires workout:write. Change a fixture." },
            default: scopedTool("workout:write", () => ({ content: [] })),
        });

        assert.equal(describeToolModule("src/tools/writer.ts", writer).requiredScope, "workout:write");
    });

    const invalid: [string, Record<string, unknown>, RegExp][] = [
        ["an undeclared plain handler", { default: () => ({ content: [] }) }, /must export its handler through scopedTool/],
        ["a missing default export", { default: undefined }, /must export its handler through scopedTool/],
        ["an unsupported scope", { default: scopedTool("workout:admin" as never, () => ({})) }, /unsupported scope/],
        ["a token-only scope", { default: scopedTool("openid" as never, () => ({})) }, /unsupported scope/],
        ["a missing name", { metadata: { description: "Requires workout:read. x" } }, /must export metadata with a name/],
        ["a blank name", { metadata: { name: " ", description: "Requires workout:read. x" } }, /must export metadata with a name/],
        ["a description without the scope", { metadata: { name: "t", description: "Do a thing." } }, /must start with "Requires workout:read. "/],
        ["a description naming another scope", { metadata: { name: "t", description: "Requires workout:write. x" } }, /must start with/],
    ];

    for (const [name, overrides, message] of invalid) {
        test(`${name} is rejected`, () => {
            assert.throws(() => describeToolModule("src/tools/fixture.ts", toolModule(overrides)), (error: unknown) => {
                assert.ok(error instanceof ToolScopeDeclarationError);
                assert.match(error.message, message);

                return true;
            });
        });
    }

    test("the declaration cannot be rewritten after the tool module is loaded", () => {
        const handler = scopedTool("workout:read", () => ({}));

        assert.throws(() => Object.defineProperty(handler, Symbol.for("workout-mcp.requiredScope"), { value: "workout:write" }), TypeError);
        assert.equal(declaredToolScope(handler), "workout:read");
        assert.equal(declaredToolScope({ [Symbol.for("workout-mcp.requiredScope")]: "workout:read" }), undefined, "only functions declare");
    });

    test("every tool xmcp registers declares workout:read and says so", async () => {
        const importMap = await import(pathToFileURL(join(import.meta.dirname, "../../.xmcp/import-map.js")).href) as {
            tools: Record<string, () => Promise<unknown>>;
        };
        const entries = [];

        for (const [file, load] of Object.entries(importMap.tools)) {
            entries.push(describeToolModule(file, await load()));
        }

        assert.deepEqual(entries.map(entry => [entry.name, entry.requiredScope]).sort(), [
            ["server_status", "workout:read"],
            ["whoami", "workout:read"],
        ]);
    });
});

describe("the tool scope manifest", () => {
    const registered = ["src/tools/a.ts", "src/tools/b.ts"];
    const valid = {
        tools: [
            { file: "src/tools/a.ts", name: "a", requiredScope: "workout:read" },
            { file: "src/tools/b.ts", name: "b", requiredScope: "workout:write" },
        ],
    };

    test("a manifest covering exactly the registered tools maps names to scopes", () => {
        assert.deepEqual([...toolScopes(valid, registered)], [["a", "workout:read"], ["b", "workout:write"]]);
    });

    const invalid: [string, unknown, RegExp][] = [
        ["no manifest", undefined, /malformed/],
        ["tools that are not a list", { tools: {} }, /malformed/],
        ["an entry without a scope", { tools: [{ file: "src/tools/a.ts", name: "a" }, valid.tools[1]] }, /malformed/],
        ["an entry with an extra field", { tools: [{ ...valid.tools[0], public: true }, valid.tools[1]] }, /malformed/],
        ["an unsupported scope", { tools: [{ ...valid.tools[0], requiredScope: "workout:admin" }, valid.tools[1]] }, /unsupported scope/],
        ["an unknown token scope", { tools: [{ ...valid.tools[0], requiredScope: "openid" }, valid.tools[1]] }, /unsupported scope/],
        ["a duplicate name", { tools: [valid.tools[0], { ...valid.tools[1], name: "a" }] }, /more than once/],
        ["a duplicate file", { tools: [valid.tools[0], { ...valid.tools[1], file: "src/tools/a.ts" }] }, /more than once/],
        ["a registered tool without an entry", { tools: [valid.tools[0]] }, /does not match the xmcp build/],
        ["an entry for a tool xmcp did not register", {
            tools: [...valid.tools, { file: "src/tools/c.ts", name: "c", requiredScope: "workout:read" }],
        }, /does not match the xmcp build/],
    ];

    for (const [name, manifest, message] of invalid) {
        test(`${name} is rejected`, () => {
            assert.throws(() => toolScopes(manifest, registered), (error: unknown) => {
                assert.ok(error instanceof ToolScopeDeclarationError);
                assert.match(error.message, message);

                return true;
            });
        });
    }
});

/** A throwaway `.xmcp`-shaped directory with fixture tool modules. */
async function buildDirectory(tools: Record<string, string>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "workout-tool-scopes-"));
    const directory = join(root, ".xmcp");
    const entries: string[] = [];

    temporaryDirectories.push(root);
    await mkdir(join(directory, "adapter"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(directory, "adapter/package.json"), JSON.stringify({ type: "commonjs" }));
    await writeFile(join(directory, "adapter/index.js"), [
        "exports.xmcpHandler = async (_request, response) => {",
        "    response.status(200).json({ jsonrpc: '2.0', id: 1, result: { reached: true } });",
        "};",
    ].join("\n"));

    for (const [file, source] of Object.entries(tools)) {
        const path = join(root, file);

        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, source);
        entries.push(`${JSON.stringify(file)}: () => import(${JSON.stringify(pathToFileURL(path).href)}),`);
    }

    await writeFile(join(directory, "import-map.js"), `export const tools = {\n${entries.join("\n")}\n};\n`);

    return directory;
}

function fixtureTool(name: string, exportLine: string, description = `Requires workout:read. ${name}.`): string {
    return [
        `import { scopedTool } from ${JSON.stringify(contextModule)};`,
        `export const metadata = { name: ${JSON.stringify(name)}, description: ${JSON.stringify(description)} };`,
        exportLine,
        "void scopedTool;",
    ].join("\n");
}

function generate(directory: string) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/tool-scopes.ts", directory], {
        cwd: join(import.meta.dirname, "../.."),
        encoding: "utf8",
        timeout: 20_000,
    });
}

describe("the build step", () => {
    test("writes the manifest from the declarations in each registered tool file", async () => {
        const directory = await buildDirectory({
            "src/tools/reader.ts": fixtureTool("reader", "export default scopedTool(\"workout:read\", () => ({ content: [] }));"),
            "src/tools/writer.ts": fixtureTool(
                "writer",
                "export default scopedTool(\"workout:write\", () => ({ content: [] }));",
                "Requires workout:write. writer.",
            ),
        });

        const result = generate(directory);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(await readFile(join(directory, "tool-scopes.json"), "utf8")), {
            tools: [
                { file: "src/tools/reader.ts", name: "reader", requiredScope: "workout:read" },
                { file: "src/tools/writer.ts", name: "writer", requiredScope: "workout:write" },
            ],
        });
        assert.deepEqual([...loadToolScopes(directory)], [["reader", "workout:read"], ["writer", "workout:write"]]);
    });

    for (const [name, exportLine] of [
        ["an undeclared tool", "export default () => ({ content: [] });"],
        ["an unsupported scope", "export default scopedTool(\"workout:admin\", () => ({ content: [] }));"],
    ] as const) {
        test(`fails on ${name} and removes the previous manifest`, async () => {
            const directory = await buildDirectory({
                "src/tools/reader.ts": fixtureTool("reader", "export default scopedTool(\"workout:read\", () => ({ content: [] }));"),
                "src/tools/broken.ts": fixtureTool("broken", exportLine),
            });

            await writeFile(join(directory, "tool-scopes.json"), JSON.stringify({ tools: [] }));

            const result = generate(directory);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /^Tool scope validation failed: Tool broken /);
            await assert.rejects(readFile(join(directory, "tool-scopes.json")), { code: "ENOENT" });
            assert.throws(() => loadToolScopes(directory), /missing or unreadable/);
        });
    }
});

describe("startup", () => {
    const declared = fixtureTool("reader", "export default scopedTool(\"workout:read\", () => ({ content: [] }));");

    test("loading the adapter fails without a manifest", async () => {
        const directory = await buildDirectory({ "src/tools/reader.ts": declared });

        assert.throws(() => loadXmcpHandler(join(directory, "adapter/index.js")), (error: unknown) => {
            assert.ok(error instanceof ToolScopeDeclarationError);
            assert.match(error.message, /missing or unreadable/);

            return true;
        });
    });

    test("loading the adapter fails when xmcp registered a tool the manifest does not cover", async () => {
        const directory = await buildDirectory({ "src/tools/reader.ts": declared, "src/tools/added.ts": declared });

        await writeFile(join(directory, "tool-scopes.json"), JSON.stringify({
            tools: [{ file: "src/tools/reader.ts", name: "reader", requiredScope: "workout:read" }],
        }));

        assert.throws(() => loadXmcpHandler(join(directory, "adapter/index.js")), /does not match the xmcp build/);
    });

    test("loading the adapter fails on a malformed manifest", async () => {
        const directory = await buildDirectory({ "src/tools/reader.ts": declared });

        await writeFile(join(directory, "tool-scopes.json"), "{");

        assert.throws(() => loadXmcpHandler(join(directory, "adapter/index.js")), /missing or unreadable/);
    });
});

describe("the pre-execution scope gate", () => {
    function quietLogger() {
        return createLogger("silent", new Writable({
            write(_chunk, _encoding, callback) {
                callback();
            },
        }));
    }

    async function gatedServer() {
        const authentication = await authenticationFixture();
        let reached = 0;
        const handler: McpHandler = async (_request, response) => {
            reached++;
            response.status(200).json({ jsonrpc: "2.0", id: 1, result: {} });
        };
        const scopes = toolScopes({
            tools: [
                { file: "src/tools/reader.ts", name: "reader", requiredScope: "workout:read" },
                { file: "src/tools/writer.ts", name: "writer", requiredScope: "workout:write" },
            ],
        }, ["src/tools/reader.ts", "src/tools/writer.ts"]);
        const server = await startServer({ host: "127.0.0.1", port: 0 }, {
            logger: quietLogger(),
            closeResources: async () => {},
            mcpHandler: requireToolScopes(handler, scopes),
            mountAuthentication: authentication.mount,
        });

        return { server, authentication, reached: () => reached };
    }

    async function post(url: URL, token: string, body: unknown) {
        const response = await fetch(url, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
            },
            body: JSON.stringify(body),
        });

        return { status: response.status, challenge: response.headers.get("www-authenticate"), body: await response.json() };
    }

    function call(name: string, id = 1) {
        return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } };
    }

    test("each scope admits only its own tools: write does not imply read, read does not imply write", async () => {
        const { server, authentication, reached } = await gatedServer();

        try {
            const cases = [
                ["workout:read", "reader", 200],
                ["workout:read", "writer", 403],
                ["workout:write", "writer", 200],
                ["workout:write", "reader", 403],
                ["workout:read workout:write", "writer", 200],
                ["unknown:scope workout:Read WORKOUT:READ", "reader", 403],
            ] as const;

            for (const [scope, tool, status] of cases) {
                const reply = await post(server.url, await authentication.token({ scope }), call(tool));
                const required = tool === "reader" ? "workout:read" : "workout:write";

                assert.equal(reply.status, status, `${scope} -> ${tool}`);

                if (status === 403) {
                    assert.equal(
                        reply.challenge,
                        `Bearer error="insufficient_scope", scope="${required}", resource_metadata="${fixtureMetadataUrl}"`,
                    );
                    assert.deepEqual(reply.body, { error: "insufficient_scope", scope: required });
                }
            }

            assert.equal(reached(), 3);
        } finally {
            await server.close();
        }
    });

    test("other methods, unknown tools, and arguments never widen or narrow the decision", async () => {
        const { server, authentication, reached } = await gatedServer();
        const reader = await authentication.token({ scope: "workout:read" });

        try {
            assert.equal((await post(server.url, reader, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
            assert.equal((await post(server.url, reader, call("not_declared"))).status, 200, "xmcp answers unknown tools");

            const withScopeArgument = {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "writer", arguments: { scope: "workout:write", scopes: ["workout:write"] } },
            };

            assert.equal((await post(server.url, reader, withScopeArgument)).status, 403);
            assert.equal((await post(server.url, reader, [call("reader", 1), call("writer", 2)])).status, 403, "any denied call in a batch");
            assert.equal(reached(), 2);
        } finally {
            await server.close();
        }
    });
});
