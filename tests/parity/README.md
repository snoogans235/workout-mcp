# Black-box MCP parity suite

These tests judge an MCP server only through HTTP: the official
`@modelcontextprotocol/client` v2 client plus raw `node:http` requests. They
never import from `src/`, so the same files can judge the current Express
server and a rewrite.

```sh
npm run test:parity
```

The suite is separate from `npm run check`. It spawns server processes but needs
no network, no real Auth0 credentials, and no `openssl` binary.

## What each run does

- Starts an **offline issuer** per test file. It is an HTTPS server on `127.0.0.1`
  that serves `/.well-known/openid-configuration` and `/jwks.json`, using a
  throwaway self-signed certificate generated in memory. It signs fixture RS256
  tokens, and can also sign with an unpublished key or with wrong
  issuer, audience, expiry, subject, or not-before claims.
- Starts the **target** with `/bin/sh -c "$PARITY_SERVER_COMMAND"` and this
  environment:

  | Variable | Value |
  | --- | --- |
  | `MCP_HOST` / `MCP_PORT` | `127.0.0.1` and a free loopback port |
  | `OAUTH_ISSUER` | the offline issuer, e.g. `https://127.0.0.1:PORT/` |
  | `OAUTH_AUDIENCE` | `https://workout-mcp.parity.example` (never contacted) |
  | `NODE_EXTRA_CA_CERTS` | the issuer certificate, so the target trusts it |
  | `DATABASE_URL` | `PARITY_DATABASE_URL`, or a refusing loopback placeholder |
  | `LOG_LEVEL` / `NODE_ENV` | `info` / `production` |

  `DATABASE_URL` is always set explicitly, so a developer database from the
  shell or the project `.env` is never used. The target is ready when
  `GET /.well-known/oauth-protected-resource` answers 200.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARITY_SERVER_COMMAND` | `exec node --enable-source-maps --import tsx src/index.ts` | Foreground start command. Start it with `exec` so the server process receives SIGINT and SIGTERM directly. |
| `PARITY_SERVER_CWD` | repository root | Working directory for the command. |
| `PARITY_DATABASE_URL` | unset | Migrated, disposable database for authenticated user resolution. |
| `PARITY_REQUIRE_DATABASE` | unset | `1` fails the run when no database is configured, instead of skipping. |
| `PARITY_EXPECTED_VERSION` | `package.json` version | Version `server_status` must report. |
| `PARITY_PORT_RANGE` | OS-assigned | `FIRST-LAST` loopback range for target ports, to avoid ranges reserved by parallel work. |
| `PARITY_STARTUP_TIMEOUT_MS` | `20000` | Readiness deadline per target. |

## Database-backed cases

Today's server resolves every verified caller to a local user in PostgreSQL
before dispatching. Cases on that path include negotiation, `tools/list`,
`server_status`, `whoami`, the 403 `insufficient_scope` challenges, unknown
tools, invalid arguments, and authenticated request ids. Without
`PARITY_DATABASE_URL`, those cases are reported as **skipped**, never as
passed.

To run every case, use the integration runner. `tests/integration/parity.integration.ts`
runs this suite with the runner's generated, migrated, owned
`workout_mcp_test_<hex>` database and `PARITY_REQUIRE_DATABASE=1`. The runner
drops that database afterwards:

```sh
npm run test:integration   # needs TEST_DATABASE_ADMIN_URL and running PostgreSQL 18
```

You can also point `PARITY_DATABASE_URL` at another disposable database that has
the identity migrations applied. The suite creates `User` and
`ExternalIdentity` rows for random `parity|…` subjects and does not clean them
up.

## Retargeting

Change only the command and environment. For example, for a server that reads
its port from `PORT`:

```sh
PARITY_SERVER_COMMAND='exec env PORT="$MCP_PORT" npx xmcp start' \
PARITY_SERVER_CWD=/path/to/rewrite \
PARITY_DATABASE_URL=postgresql://role@127.0.0.1:55432/disposable_db \
npm run test:parity
```

The target must bind only loopback at `MCP_PORT` and serve MCP at `/mcp`. It must
serve protected-resource metadata at `/.well-known/oauth-protected-resource` and
trust the issuer through `NODE_EXTRA_CA_CERTS`, or an equivalent setting mapped
in its command.
