# Native Global Owner Production Contract

## Purpose

Sverklo exposes one process-global repository runtime through stdio or
loopback-only Streamable HTTP:

```text
MCP client
    │
    │ stdio or Streamable HTTP
    ▼
one global runtime
    │
    └── one IndexerPool
          └── one Indexer, watcher, and mutation queue per repository
```

The HTTP endpoint is:

```text
http://127.0.0.1:8713/mcp
```

A project-scoped endpoint supplies a session default:

```text
http://127.0.0.1:8713/mcp?repo=<percent-encoded-registry-name>
```

## Runtime and session ownership

- One owner creates one `GlobalRuntime`.
- The runtime owns one `IndexerPool`.
- Each successful HTTP initialization owns one `GlobalSession`, MCP SDK
  `Server`, and `StreamableHTTPServerTransport`.
- Each repository runtime owns one indexer, one watcher, initialization state,
  and one serialized mutation queue.
- Repository queues are independent; work for one repository does not impose a
  global mutation queue.
- HTTP sessions share the repository pool and keep independent protocol, hint,
  and trajectory state.

`GlobalSession.close()` owns transport shutdown through the SDK server.
Session DELETE, transport close, initialization failure, and owner shutdown all
route through one memoized managed close operation. The operation removes the
session from routing and initiates close together. Concurrent cleanup callers
receive the same settlement.

## Repository initialization and health

The pool starts initial indexing and watcher readiness in the background.
Repository-bound operations wait for both.

The repository runtime retains:

- an initial-index failure;
- a watcher-readiness failure; and
- the watcher's first runtime failure.

Each failure retains its original cause. Every later `waitForIndex()` call
surfaces the applicable failure. The watcher logs every emitted error while
keeping the first failure as stable health state.

Status and explicit index-management tools keep their documented skip-wait
behavior. The health contract does not create a global circuit breaker or an
automatic watcher-repair mechanism.

## Publication and concurrency

Initial indexing, watcher-triggered updates, and explicit global mutations use
the repository's serialized mutation queue.

For a file update, parsing and embedding complete before one SQLite transaction
publishes structural rows, graph edges, chunks, references, and embeddings.
Readers observe either the complete committed file snapshot or its complete
replacement. An embedding or publication failure leaves the committed snapshot
available.

Chokidar events are advisory triggers. The API does not expose event
acknowledgements, generations, or a promise for event names, counts, latency,
or delivery across platforms.

## HTTP command and listener

```bash
sverklo serve
sverklo serve --transport streamable-http --listen 127.0.0.1:8713
```

- `--transport` defaults to `streamable-http` and accepts no other value.
- `--listen` defaults to `127.0.0.1:8713`.
- `--listen` accepts `127.0.0.1:<port>` only.
- Ports range from `0` through `65535`.
- Port `0` requests an ephemeral port.
- The MCP path is `/mcp`.
- `--global` is not accepted by `serve`.
- Unknown options and missing option values exit with status 2.

The listener validates `Origin` before session lookup or initialization.
Requests without `Origin` are valid for non-browser clients. Canonical HTTP and
HTTPS origins whose hostname is `localhost`, `127.0.0.1`, or `[::1]` are valid.
Malformed, non-loopback, and path-bearing origins receive HTTP 403.

Initialization requests without `Mcp-Session-Id` must:

- use POST;
- contain valid JSON;
- stay within 64 KiB;
- contain an MCP initialize request; and
- contain at most one non-empty, registered `repo` selector.

Malformed JSON receives HTTP 400. Oversized initialization receives HTTP 413.
Duplicate, empty, and unknown repository selectors receive HTTP 400. A request
without a session ID that is not initialization receives HTTP 400.

Requests for other paths receive HTTP 404. Requests with an unknown session ID
receive HTTP 404. Requests admitted after shutdown begins receive HTTP 503.

## Repository affinity

The initialization URL supplies `defaultRepo` to the session. The owner does
not infer affinity from later request URLs.

Tool dispatch resolves:

```ts
const repoName = explicitRepo ?? defaultRepo;
```

Prompt generation follows the same precedence. `list_repos` remains global.
Explicit `repo` permits intentional cross-repository calls from an affined
session. Two sessions with different defaults never share mutable affinity
state.

A bare `/mcp` endpoint has no default. Repository-bound tools require an
explicit selector when the registry contains multiple repositories.

## Shutdown

Owner close is idempotent and follows this phase order:

1. mark admission closed;
2. initiate HTTP listener close;
3. close every starting and active session in parallel;
4. await listener quiescence;
5. close idle HTTP connections;
6. close the shared runtime.

The owner initiates listener close before session close but does not await
listener quiescence first. This ordering allows session closure to end open SSE
connections.

Runtime close rejects tool operations that enter after shutdown admission
closes. It waits for the active-operation snapshot with
`Promise.allSettled`, then closes the pool. Pool close stops watchers, waits for
repository mutation tails, closes indexers, and aggregates failures.

The drain has no application-level handler timeout. A non-cooperative handler
can keep runtime shutdown open. The provided systemd unit supplies the host
boundary with `TimeoutStopSec=30` and `KillMode=mixed`.

## Process version

The server reads the nearest matching Sverklo `package.json` once during module
initialization. Stdio and HTTP sessions reuse that version. If package discovery
fails, the server reports `0.0.0` and emits one explicit diagnostic.

## Configuration

Register each repository under the name clients use:

```bash
sverklo register /absolute/path/to/project project
sverklo list
```

JSON MCP clients use:

```json
{
  "mcpServers": {
    "sverklo": {
      "type": "http",
      "url": "http://127.0.0.1:8713/mcp?repo=project"
    }
  }
}
```

Codex uses:

```toml
[mcp_servers.sverklo]
url = "http://127.0.0.1:8713/mcp?repo=project"
```

The shared HTTP owner has one process-wide `SVERKLO_PROFILE`. The provided unit
sets it to `nav`; client configuration does not set per-client profiles.

Global stdio remains supported. `sverklo setup --global` writes Claude Code's
global stdio entry. `sverklo init --global [project-path]` writes global Claude
and Codex instructions, registers the project, excludes `.sverklo/`, and
imports supported knowledge. It does not write project MCP configuration.

## User service

The reviewable unit source is `systemd/sverklo-owner.service`. Its installed
path is:

```text
/home/gulp/.config/systemd/user/sverklo-owner.service
```

The unit runs the checkout's built CLI under `mise`, uses the `nav` profile,
permits writes to `/home/gulp/.sverklo`, and restricts IP traffic to loopback.
`systemd/README.md` contains installation, operation, readiness, probe, client
configuration, shutdown, and troubleshooting commands.

## Verification

Focused behavior:

```bash
npx vitest run \
  src/server/http-owner.test.ts \
  src/server/http-owner-shutdown.test.ts \
  src/server/http-owner-runtime.test.ts \
  src/server/http-owner-publication.test.ts \
  src/server/probe-global-http-script.test.ts \
  src/server/mcp-server-lifecycle.test.ts \
  src/server/global-runtime-drain.test.ts \
  src/indexer/watcher.test.ts \
  src/registry/indexer-pool.test.ts \
  src/utils/package-version.test.ts
```

Repository gate:

```bash
npx tsc --noEmit
npm run lint
npm run lint:assets
npm run verify:plugin-sync
npm test
npm run build
git diff --check
```

Service gate:

```bash
systemctl --user is-enabled sverklo-owner.service
systemctl --user is-active sverklo-owner.service
systemctl --user status sverklo-owner.service --no-pager -l
systemctl --user cat sverklo-owner.service
ss -ltnp
curl --retry 20 --retry-connrefused --retry-delay 1 \
  -sS -m 3 -i http://127.0.0.1:8713/mcp
```

Real SDK gate:

```bash
SVERKLO_PROBE_REPO=sverklo \
SVERKLO_PROBE_SYMBOL=startGlobalHttpOwner \
node scripts/probe-global-http.mjs
```

The probe uses two SDK clients and verifies initialization, repository
affinity, repository listing, `status`, `lookup`, session termination,
stale-session HTTP 404, peer-session survival, and an optional explicit
cross-repository override.

## Scope boundaries

The production contract does not include:

- non-loopback HTTP;
- authentication or TLS;
- configurable browser-origin allowlists;
- handler interruption or an application drain timeout;
- automatic reconnection of live clients after service restart;
- index generations, event acknowledgements, or watcher reconciliation;
- global mutable repository affinity; or
- per-client profiles under one HTTP owner.
