#!/usr/bin/env bash
# WOR-29 probe of @xmcp-dev/auth0 against the development Auth0 tenant.
# Run from the repository root inside the Nix shell: bash spike/xmcp-auth0/probe.sh
#
# Reads credentials in place (never copied, printed or logged):
#   WORKOUT_ENV_FILE           default: <main checkout>/.env
#   WORKOUT_HTTP_PRIVATE_ENV   default: <main checkout>/manual/http-client.private.env.json
# Makes token requests and read-only Management API requests only. Ports 39200-39299.
# The current-server comparison loads root src/ and needs the root dependencies.
set -euo pipefail
cd "$(dirname "$0")"
export XMCP_TELEMETRY_DISABLED=true
if [ ! -d ../../node_modules ]; then
  (cd ../.. && npm ci --no-audit --no-fund)
fi
npm ci --no-audit --no-fund
npm run probe
