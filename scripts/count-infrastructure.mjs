#!/usr/bin/env node
// Count MCP server infrastructure lines at two commits (WOR-30 spike evidence).
//
// Usage (from any checkout of this repository):
//   node scripts/count-infrastructure.mjs [--before <sha>] [--after <sha>] [--baseline <sha>] [--files]
//
// Defaults: before = c8fc192 (Express server with whoami, WOR-21),
//           after  = d298d3e (xmcp app, sprint/snap head),
//           baseline (optional extra column) = none.
//
// Files are read from git objects (`git show <sha>:<path>`), never from the
// working tree, so the result depends only on the SHAs.
//
// Counting method ("code lines" = non-blank, non-comment lines):
//   .ts/.mjs/.js: a small lexer removes // and /* */ comments while respecting
//                 '...', "..." and `...` strings; a line counts when anything
//                 other than whitespace remains. Regex literals are not lexed
//                 (none in the counted files contain comment markers).
//   .sh:          lines whose first non-blank character is # (including the
//                 shebang) are comments.
//   .json:        every non-blank line counts (tsconfig files have no comments).
// "physical" is the raw line count, including blanks and comments.
// Only .ts/.mjs/.js/.sh/.json files are counted (Markdown is excluded).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));

// Category -> path patterns. A pattern ending in "/" matches every file below it.
// Only files that exist at the commit are counted, so one manifest serves both.
const CATEGORIES = [
    ["production: host, transport and entry point", [
        "src/index.ts", "src/server/application.ts", "src/server/listener.ts", "src/server/config.ts",
        "src/server/create-server.ts", "src/host/"]],
    ["production: tool registration, request context and scope wiring", [
        "src/server/tools/register-tools.ts", "src/server/tools/tool-registrar.ts",
        "src/authentication/tool-scopes.ts", "src/authentication/context.ts"]],
    ["production: authentication (JWT, metadata, user resolution glue)", [
        "src/authentication/requests.ts", "src/authentication/runtime.ts",
        "src/authentication/scopes.ts", "src/authentication/tokens.ts"]],
    ["production: diagnostics and errors", ["src/diagnostics/"]],
    ["production: database pool", ["src/database/"]],
    ["production: tool modules (server_status, whoami)", [
        "src/server/tools/system/server-status.ts", "src/server/tools/identity/whoami.ts", "src/tools/"]],
    ["framework configuration and build glue (xmcp)", [
        "xmcp.config.ts", "tsconfig.tools.json", "scripts/xmcp.sh", "scripts/tool-scopes.ts", "scripts/dev-server.sh"]],
    ["shared TypeScript configuration", ["tsconfig.json", "tsconfig.test.json"]],
    ["tool-reference generation scripts", ["scripts/tool-reference.sh", "scripts/tool-reference-server.ts"]],
    ["tests: infrastructure unit and official-client tests", [
        "tests/server/", "tests/host/", "tests/authentication/", "tests/diagnostics/", "tests/database/",
        "tests/support/authentication.ts", "tests/scripts/tool-reference.test.ts"]],
    ["tests: black-box parity suite (target-independent)", ["tests/parity/", "tests/integration/parity.integration.ts"]],
];
const PRODUCTION = (name) => name.startsWith("production:");

function git(...args) {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function stripCode(source) {
    let out = "";
    let state = "code";
    for (let i = 0; i < source.length; i++) {
        const c = source[i], n = source[i + 1];
        if (state === "code") {
            if (c === "/" && n === "/") { state = "line"; i++; continue; }
            if (c === "/" && n === "*") { state = "block"; i++; continue; }
            if (c === "'" || c === '"' || c === "`") state = c;
            out += c;
        } else if (state === "line") {
            if (c === "\n") { state = "code"; out += c; }
        } else if (state === "block") {
            if (c === "*" && n === "/") { state = "code"; i++; } else if (c === "\n") out += c;
        } else {
            out += c;
            if (c === "\\") { out += n ?? ""; i++; continue; }
            if (c === state) state = "code";
        }
    }
    return out;
}

function count(path, source) {
    const physical = source.endsWith("\n") ? source.split("\n").length - 1 : source.split("\n").length;
    let lines;
    if (/\.(ts|mjs|js)$/.test(path)) lines = stripCode(source).split("\n");
    else if (path.endsWith(".sh")) lines = source.split("\n").filter(line => !line.trim().startsWith("#"));
    else lines = source.split("\n");
    return { physical, code: lines.filter(line => line.trim() !== "").length };
}

function measure(sha) {
    const files = git("ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean);
    const blobs = new Map(git("ls-tree", "-r", sha).split("\n").filter(Boolean)
        .map(line => { const [meta, path] = line.split("\t"); return [path, meta.split(" ")[2]]; }));
    const result = new Map();
    const claimed = new Set();
    for (const [category, patterns] of CATEGORIES) {
        const matched = files.filter(file => !claimed.has(file) && /\.(ts|mjs|js|sh|json)$/.test(file)
            && patterns.some(pattern => pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern));
        matched.forEach(file => claimed.add(file));
        result.set(category, matched.map(file => ({ file, blob: blobs.get(file), ...count(file, git("show", `${sha}:${file}`)) })));
    }
    return result;
}

const argv = process.argv.slice(2);
const option = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const columns = [
    ["before", option("--before", "c8fc1920a1dfedc0066b4095fcae91aa01dae693")],
    ["after", option("--after", "d298d3e453fd282d3ffebb7bd514a8a7a7dea34e")],
];
const baseline = option("--baseline", undefined);
if (baseline) columns.unshift(["baseline", baseline]);
const data = columns.map(([label, sha]) => [label, git("rev-parse", `${sha}^{commit}`).trim(), measure(sha)]);

const sum = (entries) => entries.reduce((total, entry) => ({
    files: total.files + 1, code: total.code + entry.code, physical: total.physical + entry.physical }), { files: 0, code: 0, physical: 0 });
const cell = ({ files, code, physical }) => `${code} (${physical} phys, ${files} files)`;

console.log("Commits:");
for (const [label, sha] of data) console.log(`  ${label}: ${sha}`);
console.log("\nCode lines = non-blank, non-comment. Cells: code (physical, files).\n");
console.log(`| Category | ${data.map(([label]) => label).join(" | ")} |`);
console.log(`|---|${data.map(() => "---").join("|")}|`);
const totals = (filter) => data.map(([, , m]) => sum([...m].filter(([c]) => filter(c)).flatMap(([, e]) => e)));
for (const [category] of CATEGORIES) {
    console.log(`| ${category} | ${data.map(([, , m]) => cell(sum(m.get(category)))).join(" | ")} |`);
}
console.log(`| **Total production infrastructure** | ${totals(PRODUCTION).map(cell).join(" | ")} |`);
console.log(`| **Total production excluding tool modules** | ${totals(c => PRODUCTION(c) && !c.includes("tool modules")).map(cell).join(" | ")} |`);
console.log(`| **Total framework config + build glue** | ${totals(c => c.startsWith("framework")).map(cell).join(" | ")} |`);
console.log(`| **Total infrastructure tests (excl. parity)** | ${totals(c => c.startsWith("tests: infrastructure")).map(cell).join(" | ")} |`);

if (argv.includes("--files")) {
    const first = data[0][2], last = data[data.length - 1][2];
    const blobOf = (m, file) => [...m.values()].flat().find(entry => entry.file === file)?.blob;
    for (const [label, , m] of data) {
        console.log(`\n${label} files (code/physical; "=" means byte-identical at the ${data[0][0]} and ${data[data.length - 1][0]} commits):`);
        for (const [category, entries] of m) for (const e of entries) {
            const same = blobOf(first, e.file) && blobOf(first, e.file) === blobOf(last, e.file) ? " =" : "";
            console.log(`  [${category.split(":")[0].split(" ")[0]}] ${e.file} ${e.code}/${e.physical}${same}`);
        }
    }
}
