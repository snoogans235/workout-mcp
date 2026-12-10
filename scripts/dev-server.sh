#!/usr/bin/env bash
# Watch-mode development server. xmcp rebuilds the tool adapter bundle when
# src/tools changes; Node restarts the host listener when host sources or that
# bundle change. Requires MCP_PORT (see README "Local MCP server").
set -euo pipefail
cd "$(dirname "$0")/.."

npm run --silent prisma:generate

# Make sure an adapter bundle exists before the host first loads it.
bash scripts/xmcp.sh build

bash scripts/xmcp.sh dev &
xmcp_pid=$!

cleanup() {
    kill -TERM "$xmcp_pid" 2>/dev/null || true
    wait "$xmcp_pid" 2>/dev/null || true
}
trap cleanup EXIT

# tsx watch ignores the dot-directory bundle, so use Node's own watcher.
node --watch-path=src --watch-path=.xmcp/adapter --watch-preserve-output \
    --import tsx src/index.ts
