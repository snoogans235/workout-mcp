# Workout MCP

A conversation-driven workout planner and journal, centered on a detailed exercise catalog.

Selected stack: TypeScript, Node.js, Express, PostgreSQL, and Prisma. Local development first; deployment later. No application GUI.

## Current status

On the `sprint/snap` xmcp spike, the application serves a loopback-only MCP endpoint that requires a verified bearer access token, with two read-only tools: server status and caller identity (`whoami`) (see [Local MCP server](#local-mcp-server)). Automated project checks, Prisma client generation, an explicit database lifecycle boundary, and isolated PostgreSQL tests are implemented. User/external-identity persistence, identity-only migrations, and an explicit local bootstrap command are implemented and tested in isolated databases. The MCP endpoint validates bearer access tokens and resolves persisted users. The two application scopes are advertised and enforced at the shared tool boundary. Workout behavior, record-ownership enforcement, and remote connectivity remain planned.

- Prisma schema: `prisma/schema.prisma`
- [Data model and remaining invariants](docs/data-model.md)
- [Architecture](docs/architecture.md)
- [Roadmap](docs/roadmap.md)
- [FigJam schema diagrams](https://www.figma.com/board/qIflGPGcLYbqobCjAxmAIl)

The model covers exact exercise/equipment variants, locations, muscles, durable training plans, expiring session targets, and performed workouts linked to those targets.

## Development and checks

Use Node 24 and npm. On Apple Silicon macOS, the declared Nix environment supplies Node 24 and the PostgreSQL 18 tools. With [direnv](https://direnv.net/) installed and hooked into your shell, run `direnv allow` once in the project directory; the committed `.envrc` then loads the flake's development shell whenever you enter the directory. Without direnv, enter it with `nix develop`. From the project directory:

```sh
npm ci
npm run check
```

`npm ci` installs the committed lockfile dependencies. `npm run check` runs application and tool typechecking, test-source typechecking, the xmcp adapter build plus host compilation, and unit tests in order, stopping with a nonzero exit status on failure. These checks need no database, credentials, or running services. GitHub Actions uses the same install and check commands for pull requests and pushes to `main`.

Run an individual stage with `npm run typecheck`, `npm run typecheck:test`, `npm run build`, or `npm test`. Tests use Node's test runner through `tsx`; add `*.test.ts` files under `tests/`. Test sources and `prisma.config.ts` are checked without emitting files, while the build emits the xmcp adapter to ignored `.xmcp/adapter/` and the host (`src/`, excluding `src/tools`) to ignored `dist/`.

Run `npm run build` before standalone `npm test`: the host tests serve the adapter build, and lifecycle tests exercise both source and compiled entry points. `npm run check` already builds before testing. Protocol tests use ephemeral loopback listeners and the official MCP client; they do not need PostgreSQL.

### Generated MCP tool reference

After `npm ci`, generate or verify the [tool reference](docs/tool-reference.md):

```sh
npm run docs:tools:generate
npm run docs:tools:check
```

Generation writes `docs/tool-reference.md`; checking leaves it unchanged and prints `Tool reference is current.` when it matches. GitHub Actions runs the same check after `npm run check` for pull requests and pushes to `main`. It is a separate local command, so run both checks before submitting tool changes.

Author tool descriptions, parameter descriptions, annotations, and schemas in the xmcp file tools under `src/tools`. Regenerate the reference after changing that metadata and commit the generated change with its source. Generation extracts published metadata; it does not supply meaningful prose. The pinned `@cisco_open/mcptoolkit-contract` **2.0.5** CLI extracts mcpdesc **0.8.0** using protocol **2026-07-28**, validates it strictly, and renders its reference-documentation template. An automatically extracted schema/annotation appendix covers fields omitted by that template.

Required scopes are not part of MCP tool metadata, so the reference reads them from each tool's `scopedTool()` declaration, through the `.xmcp/tool-scopes.json` manifest the build writes, and lists them in a "Required scopes" table and as `requiredScope` in the appendix. Generation fails if that manifest and the published tools do not name the same tools. The `Requires <scope>.` description prefix is still required by the build, but it is not the reference's source for scopes.

Both commands first run `npm run build` (Prisma client, xmcp build with its scope manifest, and `tsc`), so an edited tool file is detected without a separate build. They then start their own loopback server with an ephemeral port. They use a dedicated tooling entry point (`scripts/tool-reference-server.ts`) that serves the built adapter, and the runner sends the fixture bearer header `Authorization: Bearer tool-reference-fixture`. That entry point mounts a fixture authentication gate that accepts only this value, resolving it to a fixed metadata user with no scopes; they need no database, real credentials, separately running server, or LLM. Production startup never selects this fixture. To select a port, use `TOOL_REFERENCE_PORT=3001 npm run docs:tools:check`; choose an unused port. The runner removes temporary `workout-tool-reference.*` files under `TMPDIR` (or `/tmp`) and stops its owned process tree on success, failure, `SIGINT`, or `SIGTERM`. Each build/extraction/rendering step has a 120-second timeout, and server readiness polling is bounded.

A missing or stale reference fails with regeneration guidance and, for stale content, a diff. Review the source change, regenerate, and check again. Startup, extraction, validation, or rendering failures also exit nonzero: fix the reported stage before regenerating. For an occupied explicit port, select another port or omit `TOOL_REFERENCE_PORT`; the runner preserves the existing listener.

## Local MCP server

> **xmcp spike (`sprint/snap`, WOR-20).** Tools are xmcp file tools compiled into xmcp's Express adapter and mounted by an application-owned listener. The host mounts bearer authentication on `/mcp` (WOR-25) and per-tool scope enforcement (WOR-26), as described in [Authenticated identity and handler context](#authenticated-identity-and-handler-context), and request correlation with safe tool errors (WOR-27), as described in [Request diagnostics and safe errors](#request-diagnostics-and-safe-errors).

Use Node 24 or `nix develop`. Start the watch-mode development server with an explicit port:

```sh
MCP_PORT=3000 npm run dev
```

`npm run dev` generates the Prisma client, builds the adapter and tool scope manifest once, then runs `xmcp dev` (rebuilds `.xmcp/adapter` when `src/tools` changes), a loop that regenerates `.xmcp/tool-scopes.json` after each rebuild, and the host under Node's watcher (restarts on changes to `src` or `.xmcp`, with a normal shutdown and startup). Right after a rebuild the host can log one `startup_failed` record before the manifest is regenerated; it restarts again when the manifest appears. While a tool's scope declaration is invalid, the generator reports why and the host stays stopped. For the compiled entry point:

```sh
npm run build
MCP_PORT=3000 npm start
```

`npm run build` runs `prisma generate`, `npm run build:tools` (`xmcp build`, which writes the adapter bundle to ignored `.xmcp/adapter/`, then `scripts/tool-scopes.ts`, which writes `.xmcp/tool-scopes.json`), and `tsc` (host in ignored `dist/`). Both the source and compiled host load the adapter and the scope manifest from `.xmcp`, so build the tools before `npm start`, `npm run debug`, or standalone `npm test`.

At the default log level, startup writes one newline-delimited JSON record to stdout:

```json
{"level":30,"event":"startup","component":"server","port":3000}
```

Connect at `http://127.0.0.1:3000/mcp` with Streamable HTTP, using the record's selected port. `MCP_PORT` is required and accepts integers from `0` to `65535`; `0` requests an ephemeral port, reported in that record. `MCP_HOST` defaults to `127.0.0.1`; empty or other values are rejected. A port already in use fails startup; there is no fallback to another port. The entry point loads optional project-root `.env` configuration, with exported variables taking precedence. The entry point always enables authentication, so startup also requires `OAUTH_ISSUER` and `OAUTH_AUDIENCE` (HTTPS URLs without credentials, query, or fragment; the audience is the protected resource) and a valid `DATABASE_URL` (see [Prisma and database configuration](#prisma-and-database-configuration)). A missing or invalid value fails startup with `startup_failed` before binding. These are validated only: no discovery, JWKS, or database connection happens until the first authenticated request. MCP clients must send `Authorization: Bearer <access token>`.

Two read-only tools are available. Both require `workout:read`, take no arguments (`{}`), and return text plus structured content:

- `server_status` returns only `status: "ok"`, `service: "workout-mcp"`, and the application version from `package.json`. The version is inlined into the adapter bundle at build time, so after a version bump run `npm run build:tools` (or `npm run build`) before starting the server.
- `whoami` returns the verified token's `principal` (`issuer` and `subject`), the resolved local `user` (`id` and `displayName`), and `scopes`: every scope granted to the access token, including any non-application scopes such as `openid`. Identity comes only from the access token; any argument is rejected. The display name is read from the local user record by user id at call time, so a database failure returns the safe `DEPENDENCY_UNAVAILABLE` error and a missing user record returns `INTERNAL_ERROR`, as JSON text with `code`, `message`, `retryable`, and `requestId` (see [Request diagnostics and safe errors](#request-diagnostics-and-safe-errors)).

A valid token without a tool's required scope receives HTTP 403 with body `{"error":"insufficient_scope","scope":"workout:read"}` and `WWW-Authenticate: Bearer error="insufficient_scope", scope="<required scope>", resource_metadata="<metadata URL>"`, before the tool runs. Obtain a new access token with that scope through the OAuth client's authorization flow before retrying; changing tool arguments cannot grant permission. Listing tools needs no application scope.

The official-client tests pin protocol version `2026-07-28` and verify the modern era; see [host protocol tests](tests/host/application.test.ts).

xmcp and its compiler are pinned to **1.15.0**. The adapter bundle carries xmcp's own compiled copy of the MCP SDK (2.4.0 according to xmcp's upstream lockfile, WOR-23); the project's own SDK pins (server/client **2.4.0**, Express helper **2.0.2**, with Express **5.3.0** and Zod **4.6.7**) apply to the host and tests, not to the bundled runtime.

The SDK Express helper's Host/Origin protections reject non-local requests with 403. Malformed JSON, unsupported content types or encodings, oversized bodies, and unsupported methods return JSON-RPC failures without stack traces; an unexpected handler failure returns a generic HTTP 500 and logs a safe `application_failed` record. xmcp's own HTTP server and `src/middleware.ts` are not used. The adapter always writes `Access-Control-*` headers from xmcp's CORS defaults (configuration can drop only `Allow-Origin`), so the host removes every `Access-Control-*` header from `/mcp` responses: the endpoint grants no cross-origin browser access.

Press Ctrl-C (`SIGINT`) or send `SIGTERM` to stop. Shutdown stops accepting connections and closes at once every connection that has not delivered a complete request: silent sockets, partial headers, and bodies still arriving. Requests whose body has fully arrived are being handled and may finish (keep-alive sockets close as they become idle); any still running after a 10-second grace period are cut. Shutdown then waits for each request's completion record, ends the shared database pool if anything created it, emits a `shutdown` event, and flushes diagnostics. If startup fails, the entry point writes a safe `startup_failed` JSON record to stderr and exits unsuccessfully; all startup failures, including an occupied port or a missing adapter build, use `CONFIGURATION_INVALID`, and the record omits configuration values and stack traces.

For extension:

- `xmcp.config.ts` selects `experimental.adapter: "express"`, `src/tools` as the only component path, the server name, and skips xmcp's own type check. Tool sources are type-checked by `tsconfig.tools.json` (bundler resolution, JSON imports, `skipLibCheck` because xmcp 1.15.0's declarations reference unresolved `@/` paths); `tsconfig.json` builds the host and excludes `src/tools`.
- Add a tool as one file under `src/tools` exporting `schema`, optional `outputSchema`, `metadata` (name, description, annotations), and a default handler wrapped in `scopedTool("workout:read" | "workout:write", handler)` from `src/authentication/context.ts`. The description must start with `Requires <scope>. `. Import that module without a `.js` extension: xmcp's bundler does not resolve NodeNext `.js` specifiers to `.ts` sources, so tool code cannot import host modules that have runtime relative imports (such as `src/identity/users.ts` or `src/database/shared.ts`). Host services reach tools through the request context instead, as `callerProfile(extra.authInfo)` does for the display name.
- `npm run build:tools` runs `scripts/tool-scopes.ts` after `xmcp build`. It loads every tool module listed in xmcp's generated `.xmcp/import-map.js`, fails the build (and removes any previous manifest) when a tool has no `scopedTool` declaration, an unsupported scope, no metadata name, or a description that does not state its scope, and otherwise writes `.xmcp/tool-scopes.json`. At startup `loadXmcpHandler` refuses a missing or malformed manifest, or one that does not list exactly the tool files in the import map, so a tool added since the last build cannot run without its scope check. The manifest exists because the adapter bundle exports only its handler: the host cannot read xmcp's tool registry, and xmcp 1.15.0 does not pass the bundled SDK's per-tool `scopeChallenge` option through to file tools.
- Scope enforcement happens twice. `requireToolScopes` in `src/authentication/tool-scopes.ts` wraps the adapter handler: it reads the `tools/call` names from the JSON-RPC body the host has already parsed (a single message or a batch), and answers 403 before xmcp runs when the caller lacks the exact required scope. Unknown tool names pass through to xmcp, which returns JSON-RPC invalid params. Inside the call, `scopedTool` checks the caller again and refuses when the context is missing, forged, or lacks the scope; that refusal, like any other failure in the call, returns the safe `INTERNAL_ERROR` tool error with the request id. Without a `mountAuthentication` (host tests only) there is no challenge to give, so tool calls fail closed in that second check.
- `src/host/application.ts` builds the Express app: request correlation on `/mcp`, then Host/Origin validation and JSON parsing, then the `MountAuthentication` seam (`mountAuthentication()` in `src/authentication/requests.ts` mounts protected-resource metadata and `/mcp` authentication), then the xmcp handler, then safe JSON-RPC errors.
- `src/host/listener.ts` owns binding, port-conflict failure, draining shutdown, resource closing, and startup/shutdown events; `src/host/xmcp-adapter.ts` loads the adapter build and its scope manifest; `src/index.ts` loads configuration, always supplies the production authentication gate from `src/authentication/runtime.ts`, and installs signal handlers. When `startServer` receives no `mountAuthentication` (host tests only), `/mcp` is unauthenticated and tool calls fail closed. Importing these modules opens no listener or database connection.
- `src/database/shared.ts` keeps one lazily created database on a process-wide `Symbol.for` key, so any code bundled into the adapter and the host would reach the same pool and the host can close it. Today only the host imports it (tools cannot, as noted above); `whoami` reaches the pool through the host's display-name lookup.
- `scripts/xmcp.sh` runs the xmcp CLI with telemetry disabled and with dotenv pointed at `/dev/null`: the xmcp compiler otherwise loads `./.env` into its process before evaluating `xmcp.config.ts`. A sentinel check found no `.env` values in the bundle either way (environment reads stay runtime `process.env` lookups), and the adapter bundle itself does not load `.env`.

### Authenticated identity and handler context

The verifier accepts RS256 access-token JWTs signed through the configured issuer's discovery/JWKS, with exact issuer/audience, required expiry and nonempty subject, and not-before validation when present. Discovery uses the configured issuer, never a token-supplied URL. The entry point creates one verifier per process, discovered on the first authenticated request; a failed discovery is retried on the next request rather than cached. Signing keys use the JWKS cache. This does not implement login, callback routes, refresh-token handling, or an authorization server.

`GET /.well-known/oauth-protected-resource` is public and returns `resource` (`OAUTH_AUDIENCE`), `authorization_servers` (`[OAUTH_ISSUER]`), `bearer_methods_supported: ["header"]`, and `scopes_supported` (`workout:read`, `workout:write`). Every HTTP method on `/mcp` requires exactly one `Authorization: Bearer` header. A missing, malformed, duplicated, or rejected credential returns 401 with body `{"error":"invalid_token"}` and `WWW-Authenticate: Bearer resource_metadata="<metadata URL>"`, plus `error="invalid_token"` when an `Authorization` header was sent. Verifier, JWKS, and database failures are not reported as `invalid_token`: they return the host's generic HTTP 500 JSON-RPC error and log a safe `application_failed` record.

After verification, and once per request before the xmcp handler runs, the identity resolver atomically creates or finds the application user through the process-wide shared database pool (`src/database/shared.ts`). First requests use neutral initial values: display name `Workout user` and timezone `UTC`. UTC is an initial default, not an inferred local timezone. Returning identities retain their display name and timezone. No provider profile is fetched, and the unlinked local bootstrap user is never selected. Conversational preference editing remains planned.

The gate attaches the verified context to the request as a frozen SDK `AuthInfo` (`request.auth`), which xmcp forwards to tools as `extra.authInfo`. Its `token` and `clientId` are empty strings, so the raw bearer token never reaches tools; `extra.workoutAuthentication` holds the context. Tools call `authenticatedRequest(extra.authInfo)` from `src/authentication/context.ts` to obtain frozen `principal` (verified `issuer` and `subject` only), `userId`, and `scopes` values; it throws when the request was not authenticated. That module has only type-level imports, so importing it from a tool does not bundle the verifier, Express, or Prisma into the adapter. No other token claims and no display name are stored in this context. The gate also attaches `extra.workoutProfile`, read through `callerProfile(extra.authInfo)`: a frozen `displayName()` bound to the resolved user id, which calls the `Authentication.lookupDisplayName` dependency (production: `findDisplayName` from `src/identity/users.ts` on the shared pool) only when a tool asks, and rejects with the lookup's own error; `scopedTool` turns it into the safe public tool error. Identity is independent of tool arguments. Scopes are enforced from this context before and inside each tool call (see the extension notes above). `workout:read` permits attempting authenticated reads of caller-owned workout, exercise, location, and equipment data; `workout:write` permits attempting mutations of those records. Each scope is independent: write does not imply read, and unknown scopes grant neither capability. Scope checks do not establish record ownership; private-row filters and relationship checks remain required follow-up work before domain tools are added. Tests inject explicit authentication fixtures to keep protocol and lifecycle checks database-free. See the [identity contract](docs/data-model.md#users-and-external-identities).

### Request diagnostics and safe errors

`LOG_LEVEL` defaults to `info`. Accepted values are `trace`, `debug`, `info`, `warn`, `error`, `fatal`, and `silent`; empty, misspelled, or other values fail before binding. Events use Pino level `30` (info); failures use `50` (error). `warn` or `error` suppress startup, shutdown, and request-completion records while retaining failures; `fatal` and `silent` suppress both. For an ephemeral port, retain `info` or a more verbose level to see the selected port. Pino is exactly pinned to **10.4.0**.

Each HTTP request reaching `/mcp` gets a fresh server-owned UUID in `X-Request-Id`; a supplied ID is replaced. Correlation runs before every other check, so Host/Origin refusals, parse errors, 401 and 403 responses, and generic 500s carry an ID too; a 500 body repeats it as `error.data.requestId`. Search JSON logs for that `requestId`. Request child loggers emit exactly one `request_completed` (response finished below HTTP 400) or `request_failed` (HTTP 400 or above, or the connection closed first) event with `component: "server"` and `durationMs`. These describe HTTP completion: a tool returning an MCP application error over successful HTTP is `request_completed` and also produces an `application_failed` record. SDK-owned malformed requests, invalid arguments, and unknown tools retain their protocol behavior.

Application tool failures return `isError: true` with JSON text containing `code`, a safe `message`, `retryable`, and the same `requestId` as the header and failure log. This includes `scopedTool`'s in-call scope refusal and a missing authenticated context, which return `INTERNAL_ERROR` as on the pre-xmcp server. The initial definitions are:

| Code | Client guidance | Retryable |
| --- | --- | --- |
| `CONFIGURATION_INVALID` | Application configuration is invalid. | `false` |
| `DEPENDENCY_UNAVAILABLE` | A required dependency is unavailable. Retry later. | `true` |
| `INTERNAL_ERROR` | An internal error occurred. | `false` |

For a known application failure, throw `new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", { cause })`, choosing the appropriate definition and component. Frozen entries in `src/diagnostics/error-definitions.ts` own the code, message, retryability, and safe diagnostic cause; logger code/cause vocabularies derive from them. Raw exception messages, stacks, and cause objects are excluded from diagnostics and client errors; logs carry only the safe cause category.

How the mapping works with xmcp:

- `src/host/application.ts` mounts the correlation middleware on `/mcp` ahead of the SDK Express helper. It sets the header, binds `{ requestId, logger }` in `requestContext` (`AsyncLocalStorage`, `src/diagnostics/errors.ts`) for the rest of the request, and logs the completion event on the response's `finish` or `close`. The bound context carries through xmcp's adapter into tool calls.
- Every tool's `scopedTool` wrapper catches any failure in the call and rethrows the result of `toolFailure` (`src/diagnostics/errors.ts`): an `ApplicationError` keeps its definition and component, anything else becomes `INTERNAL_ERROR` from component `application`, and one `application_failed` record is logged. The rethrown error's message is the public JSON, because xmcp returns a thrown tool error's message as the result text; the original error is kept only as its `cause`, which xmcp does not serialize. SDK `ProtocolError`s (branded, so the adapter's bundled SDK copy is recognized) are rethrown unchanged.
- Tool modules cannot import `src/diagnostics/errors.ts` (see the bundler note above), so `createApplication` installs `toolFailure` on a process-wide `Symbol.for("workout-mcp.toolFailure")` key with `installToolFailureMapper` from `src/authentication/context.ts`. If no host installed it, `scopedTool` still returns the generic `INTERNAL_ERROR` JSON with a fresh reference and logs nothing.
- Tool authors throw ordinary errors or `ApplicationError`s; they do not format public errors. Host services that tools call, such as the display-name lookup, let their original errors propagate to `scopedTool`.
- xmcp's own diagnostics are not used. Its `observability: { enabled: true }` option writes ECS-style JSON per tool call to `console.error`, a sink that cannot be replaced; the records include the tool name, a caller-supplied `traceparent`, and xmcp's own transaction and request IDs, which differ from `X-Request-Id`. That does not meet the allow-list rules above. xmcp's protocol-level `mcp` middleware export from `src/middleware.ts` could wrap tool calls, but it would still need the same process-wide mapping, and `scopedTool` already wraps every tool. One xmcp path is outside the host's control: if the bundled SDK's web handler itself throws, xmcp prints the raw error with `console.error("[HTTP-server] Error handling MCP request:", …)` and answers a generic JSON-RPC 500 without `data`. No current request reaches that path.

`src/diagnostics/logger.ts` permits only validated event/component/code/cause values, UUIDs, booleans, selected port, and finite duration alongside Pino's numeric level. Arbitrary fields and nested objects are dropped before serialization, with additional credential-key redaction configured. Request/response objects, bodies, tool arguments/results, workout contents, credentials, tokens, and database URLs must remain outside this logging boundary. Debug/trace levels do not enable payload logging.

In development (`NODE_ENV=development`), an unexpected host failure also prints only `[/mcp unhandled error]` to stderr; tool failures print nothing.

For captured diagnostics, pass a destination stream to `createLogger(level, destination)` and inject that logger, with an authentication fixture's `mount`, into `startServer(configuration, { logger, mountAuthentication })`. Await `server.close()` so pending output flushes; the listener flushes after its shutdown event. An injected destination remains caller-owned and is not closed by the logger. [Request diagnostics tests](tests/host/request-diagnostics.test.ts) cover request IDs, one completion event per request, correlation of header, tool error, and failure log through real xmcp tools (also under concurrency), log privacy, and development output; [diagnostics unit tests](tests/diagnostics/diagnostics.test.ts) cover the logger allow-list, level filtering, the tool failure mapping, and protocol-error passthrough.

## Prisma and database configuration

Prisma CLI, client, and PostgreSQL adapter are pinned to **7.10.1**; `pg` and its types are pinned to **8.23.1**. Root `prisma.config.ts` selects `prisma/schema.prisma` and `prisma/migrations`. After `npm ci`, these commands need no database or `DATABASE_URL`:

```sh
npm run prisma:format
npm run prisma:validate
npm run prisma:generate
```

Generation writes the `prisma-client` output to ignored `src/generated/prisma/`. Application typechecking and builds regenerate it automatically; on a clean checkout, generate before standalone `npm run typecheck:test`, and build before standalone `npm test`. Generated sources and build output are not committed. Formatting and structural validation do not approve the schema's business rules or apply it to PostgreSQL; see [remaining data-model invariants](docs/data-model.md).

Database operations require an explicitly supplied `DATABASE_URL` with PostgreSQL protocol, user, host, port, and database. Include a URL-encoded password when authentication requires it. Runtime entry points, Prisma CLI commands, and migration/lifecycle scripts load the optional project-root `.env` using Node 24's built-in loader. Exported variables take precedence, including an exported empty value; a missing file is harmless, while other loading errors produce a sanitized message.

For local configuration, copy the committed template without overwriting an existing file:

```sh
cp -n .env.example .env
```

Edit `.env` and replace every placeholder with the deliberately selected existing role, host, port, and database before running commands. The local launcher uses `127.0.0.1:55432`; this non-secret example illustrates that endpoint, with example names to replace:

```dotenv
DATABASE_URL=postgresql://example_role@127.0.0.1:55432/example_database
```

The launcher also places its Unix socket in the project's `.local/run` directory. To select that transport, use `localhost` in the URL authority and one `host` query containing the URL-encoded absolute socket directory, while retaining the explicit user, port, and database:

```dotenv
DATABASE_URL=postgresql://example_role@localhost:55432/example_database?host=%2Fpath%2Fto%2Fworkout-mcp%2F.local%2Frun
```

Replace the illustrative directory with your checkout's absolute `.local/run` path, then encode it with `encodeURIComponent`; `/` becomes `%2F`. Duplicate socket hosts, relative directories, and conflicting destination query parameters are rejected. PostgreSQL uses separate authentication rules for Unix sockets and TCP: a working local socket connection does not establish TCP password authentication. The verified local lifecycle uses the existing socket authentication configuration without changing it.

Keep `.env` private and ignored by Git; commit only the placeholder `.env.example`. A configured malformed URL, including the unedited template, is rejected even by Prisma's database-free commands. Leave `DATABASE_URL` unset and omit `.env` when only generating or checking code. To override a local value, export `DATABASE_URL` in the invoking shell. After selecting a reachable database and completing configuration, from Node 24 or the declared Nix shell run:

```sh
npm run database:check
```

The check connects, runs `SELECT 1`, and disconnects; it does not create tables, migrate, or start PostgreSQL. Success prints `Database connection succeeded.` Missing/malformed configuration is rejected before driver fallback; connection failures produce a sanitized message. Verify the selected database and transport are already reachable if the check fails. Independent read-only socket verification confirmed the database backend was released after disconnection.

For application integration, import `createDatabase` from `src/database/index.ts`, construct it once with explicit configuration, and share its `client` rather than constructing a pool per request. Import and construction do not connect. Await `connect()` explicitly and await `disconnect()` during shutdown or in a `finally` block; shutdown disconnects Prisma and ends the pool. The local MCP entry point does not invoke this boundary.

## Migration workflow

The historical initial migration creates `WeightUnit`, `User`, and `ExternalIdentity`. The subsequent `20261106120000_remove_user_weight_unit` migration drops the user weight-unit column and its enum, leaving display name and timezone on `User`. Units belong to exercise/set metrics rather than users. Fresh migration application and upgrades from populated historical identity tables are verified in isolated PostgreSQL tests; this does not establish migration state in your developer database. Catalog, planning, and history models remain unmigrated design drafts with [outstanding invariants](docs/data-model.md#integrity-boundaries). Use `migrate:deploy` for the reviewed migration set. Generating a migration from the entire current Prisma schema would also include those draft models and requires a separate review.

| Command | Purpose |
| --- | --- |
| `npm run migrate:status` | Inspect migration status for the explicitly configured database. |
| `npm run migrate:create -- --name NAME` | Use development migration tooling with `--create-only`, then review generated SQL under `prisma/migrations`. |
| `npm run migrate:dev` | Create/apply development migrations after review in an appropriate development environment. |
| `npm run migrate:deploy` | Apply the reviewed migration files to the explicitly selected database. |

All migration commands validate `DATABASE_URL` before invoking Prisma. Development migration commands use Prisma's shadow-database workflow and can require database creation privileges; `--create-only` is not a general read-only database check. Select the target and required permissions deliberately. No migration command is part of `npm run check`. Loading a supplied dataset is a separate [local database replacement workflow](#local-database-replacement).

## Local bootstrap user

With Node 24, installed dependencies, a generated Prisma client, and an already-running PostgreSQL server, select the intended application database through `DATABASE_URL` as [described above](#prisma-and-database-configuration). Review its migration status and apply the identity migrations before seeding:

```sh
npm run prisma:generate
npm run migrate:status
npm run migrate:deploy
npm run database:bootstrap-local
```

`migrate:status` reports pending migrations with a nonzero exit status; inspect the report before deploying. Migration and bootstrap write to the selected database; neither starts PostgreSQL or creates a database. Resolve existing schema/migration-history conflicts before applying the migration; these commands do not baseline an archive or overwrite existing tables.

Bootstrap creates one application `User` with the fixed UUID `00000000-0000-4000-8000-000000000001`, display name `local`, timezone `America/Indiana/Indianapolis`. To select a different initial name or timezone, set `LOCAL_USER_DISPLAY_NAME` and `LOCAL_USER_TIMEZONE` in `.env` or the invoking environment. Names must be nonempty and timezones must be supported by Node's `Intl.DateTimeFormat`. Repeating the command preserves the existing user's display name and timezone. Success prints `Local bootstrap user is available (unlinked; no authentication bypass).`

This seed has no external identity and grants no MCP access. A later verified provider identity creates its own user; it never claims the local seed by name, email, or first-login order. See the [identity persistence contract](docs/data-model.md#users-and-external-identities). If bootstrap fails, check `DATABASE_URL`, server reachability, applied migrations, and profile settings; the command reports fixed guidance without credentials.

## Local database replacement

Use a supplied, trusted **full PostgreSQL 18 custom-format archive** to restore a local dataset or load curated seed data. This replaces the target's entire `public` schema and data, including target-only objects absent from the archive. Stop the local application and other database clients first. Loading creates no backup or export; retain any existing data you need separately before proceeding.

Use Node 24, installed project dependencies, PostgreSQL 18 `pg_restore` and `psql` on `PATH`, and an already-running PostgreSQL 18 server. The target database must already exist. Its role needs permission to connect, inspect the guarded catalogs, drop the existing `public` schema and its objects, recreate that schema, and create/load the archived objects. The loader does not create roles or change authentication. Verification used the selected local superuser login; execution with a non-superuser role has not been verified.

Set a dedicated `DATABASE_LOAD_URL` in ignored `.env` or the invoking environment. Replace these illustrative names with the deliberately selected local role, port, and database:

```dotenv
DATABASE_LOAD_URL=postgresql://example_role@127.0.0.1:55432/example_local_database
```

Only explicit loopback TCP or an absolute Unix-socket directory is accepted. For a socket, use the [documented URL shape](#prisma-and-database-configuration) with `DATABASE_LOAD_URL` as the variable name. The loader never falls back to `DATABASE_URL`, `TEST_DATABASE_ADMIN_URL`, or ambient PostgreSQL connection settings. Maintenance/template databases are refused. Supply the exact database name again as confirmation:

```sh
npm run database:load -- --file /absolute/path/dataset.dump --target example_local_database
```

The archive must be a readable regular file, not a symlink. Both archive producer and source database must be PostgreSQL 18. Supported application objects belong to `public`. Plain SQL and archives missing application schema or matching `TABLE DATA` entries for their tables are rejected; this includes table-schema-only, partial table-data, and partition-parent-only archive shapes. Multi-schema and extension-dependent application datasets are unsupported; the normal built-in `plpgsql` installation is allowed. Targets with unsupported namespaces, extensions, or other guarded objects also fail before reset. Only use archives you trust: restoring their schema executes supplied SQL, and archive validation is not a sandbox.

The npm command invokes `scripts/database-load.ts` directly. It privately snapshots the supplied archive, validates its contents, and renders restore SQL without source ownership, ACLs, or tablespace placement. Static guards/reset SQL in `scripts/database-load/reset.sql` and the rendered restoration run in one `psql --single-transaction` connection. The static file contains no application table definitions; those come from the archive. The target database and its ownership remain intact, while the restored identifiers, relationships, JSON values, sequence state, and migration records come from the archive. No Prisma migrations run automatically.

Success prints `Local database replacement committed successfully.` only after commit. A failed load returns nonzero; failure during replacement rolls back to the prior committed schema and data. `SIGINT` and `SIGTERM` return 130 and 143 after owned restore connection closure/rollback. The loader removes its temporary files and manages only its own subprocesses; it does not terminate other clients to force replacement or modify the supplied archive.

Failures report fixed guidance and a PostgreSQL SQLSTATE when available, without connection values, SQL, or row contents. Check the exact local target, archive format/version, permissions, and stopped-client requirement before retrying. An occupied target fails without disconnecting its existing clients. Successful loading establishes the supplied schema and data; it does not prove compatibility with the current application revision or provide production backup/recovery guarantees.

## PostgreSQL integration tests

Use Node 24 and an already-running PostgreSQL 18 server. The selected role must be able to create/drop its test databases and terminate remaining connections to them. The runner does not start or reset the local cluster. With the existing development environment running, enter `nix develop` for Node and PostgreSQL tools.

Set a separate `TEST_DATABASE_ADMIN_URL` in ignored `.env` or the invoking environment. Select an existing administrative database outside the `workout_mcp_test_` namespace; the runner never derives this setting from the application's `DATABASE_URL`. For the local socket, replace the illustrative role, database, and encoded absolute directory:

```dotenv
TEST_DATABASE_ADMIN_URL=postgresql://example_role@localhost:55432/example_admin_database?host=%2Fpath%2Fto%2Fworkout-mcp%2F.local%2Frun
```

Run:

```sh
npm run test:integration
```

Each invocation runs `tests/integration/*.integration.ts` sequentially through the Node test runner. Each file receives its own fresh `workout_mcp_test_<32 hexadecimal characters>` database and ownership marker, with reviewed migrations applied through `migrate deploy`. This isolates schema-replacement fixtures from other persistence tests. Add database-backed scenarios there; ordinary `*.test.ts` tests remain part of the database-free `npm run check`.

The identity migration and persistence scenarios verify first/repeated/concurrent identity resolution, exact issuer/subject keys, uniqueness and rollback, restrictive relationships, display-name/timezone preservation, the unlinked bootstrap command, and removal of the historical user-unit column without changing user records or identity mappings. Catalog, planning, and history persistence remain unverified. Concurrent invocations use different databases. Application clients close before cleanup; the runner reaps subprocesses and drops only its generated, owned database on success, failure, `INT`, or `TERM`.

If cleanup fails, the command exits nonzero and reports the generated database name. Give that exact name and run context to a maintainer for targeted inspection; do not reset the development database or delete every database matching a prefix. `SIGKILL`, machine shutdown, and loss of administrative access can prevent cleanup. For an initial configuration failure, check the explicit admin URL, PostgreSQL major version, and role privileges before retrying.

### Test database artifacts

Artifacts are optional. Select a mode in the invoking environment:

| Mode | Result |
| --- | --- |
| `TEST_DB_ARTIFACT=off` (default) | No dump. |
| `TEST_DB_ARTIFACT=on-failure` | Dump only when the test/migration run fails or is interrupted. |
| `TEST_DB_ARTIFACT=always` | Dump on every run. |

```sh
TEST_DB_ARTIFACT=on-failure npm run test:integration
```

Artifact modes require PostgreSQL 18 `pg_dump` and `pg_restore` on `PATH`; the Nix environment supplies them. Before each file's database cleanup, the runner dumps only that generated test database in custom format and validates it with `pg_restore --list`. Validated dumps stay under ignored `.local/test-artifacts/`, with directory mode `0700` and file mode `0600`. Existing artifact paths and symlinks are rejected. Dump or validation errors are reported, make the run fail, and still invoke database cleanup.

Custom archives can retain owner role metadata. Any later `pg_restore` operation must use `--no-owner --no-acl`; `pg_dump --no-owner` alone does not suppress ownership restoration for custom format. These test artifacts are not a production backup/restore workflow. Keep fixtures synthetic and free of credentials or development/production data; artifact names and runner output do not contain connection URLs or passwords.

The dedicated PostgreSQL 18 CI job runs the same integration command with artifact mode `off`. Dump uploads are disabled for this public repository; restricted CI uploads are deferred. Local artifact modes remain available.


## Agent setup

This project selects reusable agents and skills from the separate `agent_workflows` checkout. Preview and install the project-local copies:

```sh
bash scripts/setup_agents.sh --platforms claude --dry-run
bash scripts/setup_agents.sh --platforms claude
```

Use `--platforms chat-gpt` for Codex/ChatGPT, or `claude,chat-gpt` for both. The project uses sprint delivery (`workflow=sprint` in `.agent-workflow`); pass `--workflow sprint` to have the installer confirm that designation. Start a new agent session after installing. If that checkout is not at `../../agent_workflows`, pass `--workflow-repo DIRECTORY` or set `AGENT_WORKFLOWS_DIR`. See [AGENTS.md](AGENTS.md) for the selected agent, roadmap sources, planning boundaries, and tracker setup requirements. Installation does not start planning or create tickets.
