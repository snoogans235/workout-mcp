#!/usr/bin/env bash
# Watch-mode development server. xmcp rebuilds the tool adapter bundle when
# src/tools changes; a polling loop then regenerates the tool scope manifest;
# Node restarts the host listener when host sources, that bundle, or the
# manifest change. Requires MCP_PORT (see README "Local MCP server").
set -euo pipefail
cd "$(dirname "$0")/.."

npm run --silent prisma:generate

# Make sure an adapter bundle and scope manifest exist before the host first loads them.
npm run --silent build:tools

bash scripts/xmcp.sh dev &
xmcp_pid=$!

# xmcp dev clears .xmcp when it starts, which removes tool-scopes.json, and
# rebuilds the bundle on each tool change. After every bundle change, rerun the
# scope generator in a fresh process (so edited tool modules are reloaded).
# Until it succeeds the host refuses to start, rather than serving tools
# without their scope check.
stamp_directory="$(mktemp -d "${TMPDIR:-/tmp}/workout-tool-scopes.XXXXXXXX")"
(
    while sleep 1; do
        if [[ -f .xmcp/adapter/index.js && .xmcp/adapter/index.js -nt "$stamp_directory/stamp" ]]; then
            touch "$stamp_directory/stamp"
            node --import tsx scripts/tool-scopes.ts || true
        fi
    done
) &
scopes_pid=$!

cleanup() {
    kill -TERM "$xmcp_pid" "$scopes_pid" 2>/dev/null || true
    wait "$xmcp_pid" "$scopes_pid" 2>/dev/null || true
    rm -rf "$stamp_directory"
}
trap cleanup EXIT

# tsx watch ignores the dot-directory build, so use Node's own watcher.
node --watch-path=src --watch-path=.xmcp --watch-preserve-output \
    --import tsx src/index.ts
