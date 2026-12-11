#!/usr/bin/env bash
# WOR-23 xmcp probe: clean install, Prisma generate, xmcp build, typecheck, run checks.
# Run inside the project Nix shell (Node 24): bash spike/xmcp-probe/probe.sh
set -euo pipefail
cd "$(dirname "$0")"
export XMCP_TELEMETRY_DISABLED=true
npm ci --no-audit --no-fund
npm run probe
