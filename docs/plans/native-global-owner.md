# Native Global Owner

## Contract

The global owner supports global stdio and loopback Streamable HTTP. This
document defines its ownership, concurrency, failure, and shutdown behavior.

## Goals

- Share one lazily populated repository pool across global MCP sessions.
- Keep MCP protocol state isolated per session.
- Publish file-level index changes atomically.
- Serialize mutations within a repository while allowing different repositories
  to progress independently.
- Shut down in dependency order without closing an indexer underneath an active
  tool handler.
- Expose Streamable HTTP only on the loopback interface with strict browser
  Origin validation.

## Non-goals

- Non-loopback or remotely accessible HTTP serving.
- Configurable host, path, or browser-origin allowlists.
- Index generations, watcher event acknowledgements, or reconciliation.
- A timeout that abandons non-cooperative tool handlers during shutdown.
- Changing the public `GlobalRuntime`, `GlobalSession`, or `GlobalOwner`
  interfaces to expose lifecycle bookkeeping.

## Ownership model

The global owner separates three lifetimes:

1. A `GlobalRuntime` owns one `IndexerPool`.
2. Each protocol connection owns a `GlobalSession`, including its MCP SDK
   `Server`, transport, hint engine, and trajectory buffer.
3. Each lazily opened repository in the pool owns one `Indexer`, one file
   watcher, its initialization promise, and one serialized mutation queue.

Global stdio creates one runtime and one session. The HTTP owner creates one
runtime for the listener and a separate session and SDK transport for each
successful MCP initialization. Closing a session does not close the shared
runtime.

The exported lifecycle interfaces stay small. Factory-created runtimes are
associated with a private operation tracker, so custom `GlobalRuntime`
implementations retain their existing behavior and contract.

## Request and mutation flow

Every tool call in a factory-created global session enters the runtime operation
tracker before resolving its repository. Once runtime shutdown begins, later tool
calls fail with `Global runtime is closing`.

The pool lazily creates repository runtimes from the global registry. Initial
indexing, watcher-driven changes, and explicit global mutation tools use the
same repository-local promise tail. Mutations to one repository therefore run
in order without imposing a global queue across unrelated repositories.

The watcher is an advisory trigger, not a transaction boundary. Its ready
promise establishes watcher startup. The first watcher failure is retained:
a failure before readiness rejects startup, while a failure after readiness
makes subsequent `waitForIndex()` calls fail with that original cause. Later
errors are logged but do not replace the first failure. The design does not
promise that every filesystem event is observed with a particular name, count,
or latency.

Initial indexing and watcher readiness have separate retained failure state.
Repository-bound operations surface either failure with its original cause.
Logging a startup failure never converts it into successful readiness.

For a single-file reindex, parsing and embedding finish before publication.
Structural rows, graph edges, chunks, references, and embeddings are then
written in one SQLite transaction. Readers see the previous complete snapshot
until that transaction commits; an embedding failure leaves that snapshot
unchanged.

## Streamable HTTP boundary

`sverklo serve` accepts only the `streamable-http` transport. It defaults to
`127.0.0.1:8713`, and `--listen` accepts only
`127.0.0.1:<port>`. Port `0` is supported for ephemeral test binding. The MCP
endpoint is `/mcp`; `--global` is not a `serve` option.

Before session lookup or initialization, the owner validates the `Origin`
header. Requests without an Origin are allowed for non-browser MCP clients.
Canonical HTTP and HTTPS origins for `localhost`, `127.0.0.1`, and `[::1]` are
allowed. Malformed origins, origins containing a path, and non-loopback origins
receive HTTP 403.

MCP initialization creates and connects a session transport before publishing
it in the session map. Failed initialization closes the partially created
transport and session. Requests for existing sessions route by
`Mcp-Session-Id`; termination closes and removes only that session.

An initialization URL may contain one non-empty `repo` selector. The owner
validates it against the registry and stores it as the session default. An
explicit tool or prompt `repo` overrides the default, and `list_repos` remains
global. Duplicate, empty, and unknown selectors receive HTTP 400. A bare
endpoint retains unscoped global behavior.

Initialization bodies are limited to 64 KiB. Malformed JSON receives HTTP 400,
oversized bodies receive HTTP 413, unknown paths receive HTTP 404, unknown
session IDs receive HTTP 404, and requests admitted after shutdown begins
receive HTTP 503.

## Shutdown order

Shutdown is idempotent at the owner, session, runtime, pool, and watcher layers.

The HTTP owner first initiates listener close to stop admission, then closes all
starting and active sessions in parallel. It does not await listener quiescence
before closing sessions because an open SSE connection may require its session
close to settle. After session-close attempts settle, it awaits the listener
close and closes idle HTTP connections, then closes the shared runtime last.
Runtime close rejects new global tool operations, waits for the snapshot of
active operations with `Promise.allSettled`, and only then closes the pool. Pool
close stops all watchers, waits for repository mutation tails, closes indexers,
and reports collected failures as an aggregate error.

This is an honest drain: an active handler that never settles can keep shutdown
open indefinitely. There is no forced-interruption policy in the current
contract.

The MCP server version is read from the nearest matching Sverklo
`package.json` once during module initialization. Every session reuses that
value, so connection setup performs no synchronous version-file probe. If no
matching package is found, the server reports `0.0.0` and emits one explicit
diagnostic.

## Verification

Focused regressions cover:

- multiple HTTP sessions sharing one runtime;
- independent session termination;
- cleanup after failed session initialization;
- idempotent and aggregate-error shutdown;
- rejection and acceptance of the documented Origin forms;
- draining successful and failed global tool operations before pool close;
- repository-local mutation serialization and watcher ownership;
- retained initial-index and watcher-readiness failures;
- atomic file publication and preservation of the old snapshot on embedding
  failure;
- two real HTTP sessions seeing the committed complete snapshot during a
  blocked publication and its complete replacement after release; and
- eventual watcher-driven visibility through the HTTP transport.

The implementation is also covered by the repository typecheck, lint, full test,
and production build commands.

## Verification commands

```bash
npx vitest run \
  src/server/http-owner.test.ts \
  src/server/http-owner-shutdown.test.ts \
  src/server/http-owner-runtime.test.ts \
  src/server/http-owner-publication.test.ts \
  src/server/probe-global-http-script.test.ts \
  src/indexer/watcher.test.ts \
  src/registry/indexer-pool.test.ts
npm run build
npx tsc --noEmit
npm run lint
npm run lint:assets
npm run verify:plugin-sync
npm test
git diff --check
```

The real-client foreground and restart probe is
`node scripts/probe-global-http.mjs` with the `SVERKLO_PROBE_*` inputs
documented in `systemd/README.md`. Watcher eventuality remains a separate
integration concern; index generations and watcher reconciliation remain
non-goals.
