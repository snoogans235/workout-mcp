#!/usr/bin/env bash
# Run the pinned xmcp CLI (build or dev) with telemetry off and without
# build-time .env loading. The compiler otherwise loads ./.env into its own
# process before evaluating xmcp.config.ts; this keeps local secrets away from
# config code and bundler plugins. Runtime configuration still comes from the
# host's environment and its own .env loading.
set -euo pipefail
cd "$(dirname "$0")/.."

export XMCP_TELEMETRY_DISABLED=true
export DOTENV_CONFIG_PATH=/dev/null
export DOTENV_CONFIG_QUIET=true

exec node_modules/.bin/xmcp "$@"
