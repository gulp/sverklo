# Native Global Owner: Lifecycle Hardening and Production Cutover Plan

## 1. Outcome

Replace per-project Sverklo stdio processes and the temporary
`supergateway`-based owner with one native, user-level systemd service:

```text
Claude / Codex / Cursor project config
        │
        │ Streamable HTTP
        ▼
http://127.0.0.1:8713/mcp?repo=<registry-name>
        │
        ▼
one native Sverklo global owner
        │
        ├── one MCP session per client connection
        └── one shared IndexerPool
              └── one Indexer + watcher + mutation queue per repository
```

The cutover is complete only when all of the following are simultaneously true:

1. The four lifecycle findings from the branch review are fixed and covered by
   deterministic regressions.
2. `sverklo-owner.service` runs the native `sverklo serve` implementation, not
   `supergateway` or a stdio child.
3. Every in-scope project uses a Streamable HTTP Sverklo entry; no in-scope
   project config starts a Sverklo stdio process.
4. A project-scoped client can call Sverklo without manually adding `repo` to
   every tool call.
5. A real SDK client proves initialization, repository affinity, tool calls,
   two-session isolation, session termination, and survival across a service
   restart.
6. The source branch, service state, configuration census, and end-to-end probe
   are all green at the same revision.

### Acceptance criteria

- `systemctl --user is-enabled sverklo-owner.service` prints `enabled`.
- `systemctl --user is-active sverklo-owner.service` prints `active`.
- `systemctl --user cat sverklo-owner.service` contains a native
  `sverklo serve` invocation and contains neither `supergateway` nor
  `/home/gulp/mcp_servers/sverklo-owner`.
- A census command reports zero in-scope project `mcpServers.sverklo` entries
  with a `command` field.
- The HTTP E2E probe exits zero before and after
  `systemctl --user restart sverklo-owner.service`.
- The repository typecheck, lint, complete test suite, and production build all
  pass.

## 2. Current state and gap

The branch already implements:

- one owner-scoped `GlobalRuntime`;
- one SDK `Server` and transport per HTTP session;
- one shared `IndexerPool`;
- repository-local mutation serialization;
- atomic `reindexFile()` publication after embedding;
- active global tool-handler draining before pool close;
- loopback-only binding and Origin validation; and
- focused plus full-suite verification.

The branch review found four remaining gaps:

1. `transport.onclose` removes the map entry but does not close the associated
   `GlobalSession`.
2. watcher errors after `ready` are logged but do not make later
   `waitForIndex()` calls fail;
3. listener close and session close are started in one `Promise.allSettled`,
   so the intended shutdown phase ordering is implicit; and
4. no deterministic test drives an in-flight mutation through the shared
   runtime while two HTTP sessions read.

The host is also not cut over:

- `sverklo-owner.service` is installed but disabled and inactive;
- its `ExecStart` points to `/home/gulp/mcp_servers/sverklo-owner`;
- that wrapper's `owner` script is `scripts/not-ready.mjs`;
- nothing is listening on `127.0.0.1:8713`; and
- multiple real project `.mcp.json` files still start Sverklo over stdio.

### Evidence sources

- `src/server/http-owner.ts`
- `src/server/mcp-server.ts`
- `src/registry/indexer-pool.ts`
- `src/indexer/watcher.ts`
- installed
  `node_modules/@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js`
- `/home/gulp/.config/systemd/user/sverklo-owner.service`
- `/home/gulp/mcp_servers/sverklo-owner/package.json`
- the live project-config census described in section 10

### Code-intelligence note

The checkout was registered and indexed locally with:

```bash
sverklo register /home/gulp/src/sverklo
sverklo reindex /home/gulp/src/sverklo
```

The index completed, but this REPL remained attached to the vault-scoped
`everything-tooling` MCP server and could not retrieve the newly registered
cross-repository symbols. No result from that mismatched server is used as
design evidence. Exact references, installed dependency source, tests, and live
service/config state are authoritative for this plan.

### Acceptance criteria

- An implementing agent can reproduce every current-state claim with the paths
  and commands above.
- No implementation task relies on the stale handoff or on the mismatched MCP
  retrieval result.
- The unrelated uncommitted `.mcp.json` correction is either committed as its
  own configuration-fix commit or deliberately excluded from lifecycle commits.

## 3. Design constraints

### Required invariants

1. **One owner, one runtime.** The HTTP listener owns exactly one
   factory-created `GlobalRuntime`.
2. **One connection, one session.** Each successful MCP initialization owns
   exactly one `GlobalSession` and one
   `StreamableHTTPServerTransport`.
3. **Exactly-once session close.** Client DELETE, transport close,
   initialization failure, and owner shutdown may race, but
   `GlobalSession.close()` runs once.
4. **Removal and close are one operation.** No code path may remove an active
   session from routing without also initiating its idempotent close.
5. **No new work after shutdown admission closes.** Once owner close begins,
   new initialization and new runtime tool operations are rejected.
6. **Ordered shutdown initiation.** Stop listener admission first, then close
   sessions, then close the runtime. Do not await listener quiescence before
   closing sessions because open SSE connections may require session close to
   let the listener finish.
7. **Repository-local serialization.** Mutations for one repository remain
   serialized; different repositories remain independent.
8. **Atomic publication.** Readers see the old complete snapshot or the new
   complete snapshot, never a structural/embedding mixture.
9. **Sticky watcher failure.** The first chokidar error is retained as
   repository health state. Later `waitForIndex()` calls fail with that cause.
10. **Project affinity is session-local.** An HTTP endpoint may supply a default
    repository for the created session. Explicit tool and prompt `repo`
    arguments override it.
11. **Loopback only.** No task may broaden host binding or Origin policy.
12. **No speculative generations or reconciliation.** Do not add index
    generations, event acknowledgements, or watcher repair in this slice.

### Explicit non-goals

- remote or LAN HTTP exposure;
- authentication or TLS;
- a handler-drain timeout;
- reconnecting an already-running MCP client across a service restart;
- automatic deletion of arbitrary `.mcp.json` files;
- modifying non-Sverklo MCP entries;
- changing the vault's intentional Codex pin from `everything-tooling`; and
- publishing, pushing, or opening a PR without explicit human direction.

### Acceptance criteria

- Every production change maps to at least one required invariant.
- No diff adds configuration for a non-loopback host.
- No diff introduces a public index-generation or watcher-acknowledgement
  interface.
- The vault's `.codex/config.toml` remains pinned to
  `/home/gulp/Vaults/everything-tooling`.

## 4. Deep module: HTTP session ownership

### Interface

Keep the package-level `GlobalHttpOwner` interface unchanged:

```ts
export interface GlobalHttpOwner {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly path: string;
  close(): Promise<void>;
}
```

Create one internal session-ownership module in
`src/server/http-owner.ts` or, if the implementation becomes clearer as a
separate file, `src/server/http-session-registry.ts`.

Its external interface to the owner should be no larger than:

```ts
interface HttpSessionRegistry {
  create(defaultRepo?: string): Promise<ManagedHttpSession>;
  get(id: string): ManagedHttpSession | undefined;
  close(id: string, reason: SessionCloseReason): Promise<void>;
  closeAll(reason: SessionCloseReason): Promise<PromiseSettledResult<void>[]>;
}

interface ManagedHttpSession {
  readonly session: GlobalSession;
  readonly transport: StreamableHTTPServerTransport;
  readonly id: string | undefined;
  activate(id: string): void;
  close(reason: SessionCloseReason): Promise<void>;
}
```

The exact type names may change, but callers must not manipulate the active map,
starting set, `closePromise`, or transport callbacks directly. If the
implementation remains in `http-owner.ts`, preserve the same ownership
boundary with private closures.

### Implementation rules

1. `ManagedHttpSession.close()` owns one memoized `closePromise`.
2. The first close call:
   - marks the record closing;
   - removes it from both starting and active collections, conditionally
     deleting only if the active map still points to the same record;
   - calls `GlobalSession.close()`; and
   - records/logs the close reason only for diagnostics, never as protocol
     behavior.
3. Repeated close calls return the identical promise.
4. Configure SDK `onsessionclosed` for client DELETE. The installed SDK invokes
   this hook before its own transport `close()`, so the hook must route through
   the memoized managed close.
5. Keep `transport.onclose` as a fallback for transport-originated closure, but
   route it through the same managed close. It must not merely delete the map
   entry.
6. A transport callback must use `void managed.close(...)` plus explicit error
   logging because the SDK `onclose` callback is not awaited.
7. Initialization cleanup, owner shutdown, client DELETE, and transport close
   must all call the same close operation.
8. Do not call `transport.close()` separately from `GlobalSession.close()`;
   `Server.close()` owns its connected transport.
9. If initialization never yields a session ID, close the managed session
   before returning.
10. If session creation or transport connection fails, preserve both the
    primary error and cleanup error in an `AggregateError`.

### Deliverables

- A single session-ownership implementation behind the small interface above.
- Removal of direct `sessions.delete(...)` cleanup from transport callbacks.
- Removal of duplicated session-cleanup branches from initialization and owner
  shutdown where the registry now owns them.
- Tests in `src/server/http-owner-shutdown.test.ts` proving the behaviors below.

### Tests

Add focused tests that:

1. connect two clients;
2. terminate session A with the SDK client transport;
3. assert session A's mocked `close` behavior ran exactly once;
4. assert a second transport-close callback does not increment the count;
5. assert session A's ID returns 404 after termination;
6. assert session B still lists and calls tools;
7. race `owner.close()` with `transportA.terminateSession()` and assert session A
   closes once;
8. make session close reject and assert owner shutdown preserves the error while
   still closing all other sessions and the runtime; and
9. make initialization and cleanup both reject and assert both causes survive.

### Acceptance criteria

- There is no path that deletes a session ID without invoking managed close.
- Client DELETE causes `GlobalSession.close()` exactly once.
- Owner shutdown and client DELETE may race without duplicate close.
- One session's close does not close the shared runtime or another session.
- All cleanup errors are observable; none are silently swallowed.

## 5. Watcher health as a sticky lifecycle signal

### Interface

Deepen the existing `Watcher` module without introducing an event-emitter port:

```ts
export interface Watcher {
  readonly ready: Promise<void>;
  readonly failure: unknown | undefined;
  close(): Promise<void>;
}
```

`failure` is a getter backed by the first chokidar error. It is deliberately a
state query, not a rejecting promise, so a post-readiness error cannot create an
unhandled rejection when no caller is awaiting it.

### Implementation steps

1. In `startWatcher()`, add `let failure: unknown`.
2. In the single chokidar `"error"` listener:
   - log every emitted error;
   - store only the first error with `failure ??= error`;
   - reject `ready` if readiness has not settled; and
   - leave an already-resolved `ready` promise resolved.
3. Return `get failure() { return failure; }`.
4. Delete `RepositoryRuntime.watcherError`.
5. Keep `RepositoryRuntime.initialization` responsible only for waiting for
   initial indexing and watcher readiness.
6. After awaiting initialization, `IndexerPool.waitForIndex()` reads
   `repository.watcher.failure`.
7. If a failure exists, throw
   `File watcher failed for repository "<name>"` with the retained error as
   `cause`.
8. Preserve existing behavior for tools that intentionally skip
   `waitForIndex()`; do not silently expand this change into a global circuit
   breaker.
9. `Watcher.close()` must still cancel pending debounce timers, close chokidar,
   and wait for its local queue when no pool queue was supplied.

### Deliverables

- Updated `Watcher` interface and implementation.
- Simplified `RepositoryRuntime` with no duplicated watcher-error state.
- Updated watcher and pool mocks exposing a mutable `failure` getter.
- Focused regressions in `src/indexer/watcher.test.ts` and
  `src/registry/indexer-pool.test.ts`.

### Tests

1. Startup error:
   - emit `error` before `ready`;
   - assert `ready` rejects;
   - assert `failure` is the same error.
2. Post-readiness error:
   - emit `ready`;
   - await `ready`;
   - emit `error`;
   - assert `failure` is the same error.
3. First-error retention:
   - emit two errors;
   - assert both are logged;
   - assert `failure` retains the first.
4. Pool propagation:
   - create a repository runtime;
   - resolve initialization;
   - inject a post-readiness watcher failure;
   - assert every later `waitForIndex()` call rejects with the repository
     message and original cause.
5. Shutdown:
   - assert watcher close and indexer close still run after a watcher failure.

### Acceptance criteria

- A watcher error emitted at any time is discoverable through `failure`.
- Post-readiness watcher failure makes subsequent `waitForIndex()` calls fail.
- No rejecting health promise is left unobserved.
- The first failure cause is stable and preserved.
- Watcher shutdown behavior remains unchanged.

## 6. Explicit shutdown phases without SSE deadlock

### Required phase order

Implement owner close as four explicit phases:

1. close admission (`closing = true`);
2. initiate HTTP listener close synchronously;
3. close every starting and active managed session in parallel;
4. await listener quiescence, then close the shared runtime.

Do **not** await the listener-close promise before initiating session close.
Node's HTTP server close callback may wait for open SSE connections, while those
connections may require transport/session close to end.

### Implementation steps

1. Keep `closeHttpServer()` as the operation that calls `server.close()`
   immediately and returns a promise for quiescence.
2. At the start of the memoized owner close:

   ```ts
   closing = true;
   const listenerClose = closeHttpServer(httpServer);
   ```

3. After `listenerClose` has been created, call
   `sessionRegistry.closeAll("owner-shutdown")` and await all session results.
4. Await `listenerClose` after session close has been initiated/completed.
5. Always call `runtime.close()` last, even if listener or session close failed.
6. Collect errors in deterministic phase order:
   - listener;
   - sessions in stable snapshot order;
   - runtime.
7. Throw one `AggregateError` after every phase has had a chance to complete.
8. Preserve owner-close idempotency by returning the same `closePromise`.

### Deliverables

- An owner-close implementation whose source visibly expresses the four phases.
- No single `Promise.allSettled` mixing listener and session initiation.
- A test-only listener-close observation seam only if Node's real server cannot
  prove ordering; do not add it to the package exports.

### Tests

1. Record ordered events:
   `listener-close-called`, `session-close-called`, `runtime-close-called`.
2. Assert listener close is called before the first session close.
3. Hold one session close open and assert runtime close has not started.
4. Reject listener close and one session close; assert runtime still closes and
   the final aggregate contains both failures in phase order.
5. Keep an SSE-capable client connected and assert owner close completes rather
   than deadlocking.
6. Assert repeated `owner.close()` returns the identical promise.

### Acceptance criteria

- Listener admission stops before session close begins.
- Owner shutdown completes with an open HTTP session.
- Runtime close never starts before all session-close attempts settle and the
  listener-close result is known.
- Every phase runs despite earlier failures.
- Error ordering is deterministic.

## 7. Deterministic two-session publication proof

### Internal runtime seam

Add one internal, non-package-exported constructor:

```ts
/** @internal - lifecycle integration tests and protocol adapters only. */
export function startGlobalHttpOwnerWithRuntime(
  runtime: GlobalRuntime,
  options?: GlobalHttpOwnerOptions,
): Promise<GlobalHttpOwner>;
```

`startGlobalHttpOwner()` remains the public convenience function and delegates
to it with `createGlobalRuntime()`. Do not re-export the internal constructor
from `src/index.ts`.

This is a real seam, not test-only abstraction: stdio and HTTP already adapt the
same `GlobalRuntime`, while the internal constructor makes ownership transfer
explicit and lets tests drive the shared pool without filesystem-event timing.

### Test steps

Add a deterministic test in `src/server/http-owner.test.ts` or a focused
`src/server/http-owner-concurrency.test.ts`:

1. create a temporary registered repository with `oldSymbol`;
2. create a factory runtime with `createGlobalRuntime()`;
3. start the HTTP owner with `startGlobalHttpOwnerWithRuntime(runtime, {
   port: 0 })`;
4. connect two real SDK clients and transports;
5. force initial indexing and verify both clients resolve `oldSymbol`;
6. obtain the repository indexer through the owned runtime;
7. replace the file contents with `newSymbol`;
8. spy on that indexer's `embed()` so the mutation signals
   `mutationReachedEmbedding`, waits on `releaseEmbedding`, and then delegates
   to the real embedder;
9. invoke the mutation directly through:

   ```ts
   runtime.pool.runMutation("fixture", indexer =>
     indexer.reindexFile("src/subject.ts", sourcePath, "typescript")
   );
   ```

10. await `mutationReachedEmbedding`; this is the application-owned fence;
11. through both HTTP clients, assert:
    - `oldSymbol` is present;
    - `newSymbol` is absent; and
    - embedding coverage equals chunk count;
12. release embedding and await the mutation;
13. through both clients, assert:
    - `newSymbol` is present;
    - `oldSymbol` is absent; and
    - embedding coverage still equals chunk count;
14. terminate client A and prove client B still observes the new snapshot; and
15. close the owner and restore every spy/environment mutation in `finally`.

### Constraints

- Do not trigger the mutation through chokidar.
- Do not sleep or poll for an event name/count.
- Do not mock SQLite, the SDK clients, the HTTP transports, or
  `Indexer.reindexFile()`.
- Blocking the real embed call is allowed because it is the pre-publication
  application seam.
- The test must fail if structural rows publish before embeddings complete.

### Acceptance criteria

- Two real HTTP sessions observe the old complete snapshot during one directly
  controlled in-flight mutation.
- Both observe the new complete snapshot after publication.
- The test has no dependency on watcher timing.
- The test crosses HTTP, MCP dispatch, shared runtime, repository pool,
  indexer, and SQLite transaction layers.

## 8. Session-level repository affinity for HTTP projects

### Problem

A single global owner may have many registered repositories. Existing
project-scoped stdio configs omit `repo` because the process owns one root.
Replacing those configs with the same bare HTTP URL would make ordinary tool
calls ambiguous and would require every agent prompt to supply `repo`.

### Interface

Support an optional, validated repository selector on the initialization URL:

```text
http://127.0.0.1:8713/mcp?repo=everything-tooling
```

Add a session-options value object:

```ts
export interface GlobalSessionOptions {
  readonly defaultRepo?: string;
}

export async function createGlobalSession(
  runtime: GlobalRuntime,
  options?: GlobalSessionOptions,
): Promise<GlobalSession>;
```

Explicit tool/prompt arguments override `defaultRepo`. A bare `/mcp` endpoint
retains current global behavior.

### Implementation steps

1. Parse `repo` only on an initialization request without `Mcp-Session-Id`.
2. Reject more than one `repo` value, an empty value, or an unknown registry
   name with HTTP 400 and an actionable JSON-RPC error.
3. Store the validated value in the newly created `GlobalSession`; never infer
   it again from later request URLs.
4. In global tool dispatch:

   ```ts
   const repoName = explicitRepo ?? defaultRepo;
   ```

5. In prompt generation, use explicit prompt `repo`, then `defaultRepo`.
6. In session instructions, say which default repository is active.
7. `list_repos` remains global and ignores the default.
8. Explicit `repo` continues to allow intentional cross-repository queries.
9. Do not add headers, cookies, or global mutable "current repo" state.
10. URL-encode registry names in generated configuration.

### Deliverables

- `GlobalSessionOptions`.
- HTTP initialization validation and propagation.
- Unit tests for defaulting, override, unknown repo, empty repo, and two
  simultaneous sessions with different defaults.
- README examples for bare global HTTP and project-affined HTTP.

### Acceptance criteria

- A client connected to `?repo=sverklo` can call `lookup` without a `repo`
  argument.
- An explicit `repo:"everything-tooling"` call overrides the session default.
- Two sessions with different URL defaults never leak affinity.
- Unknown defaults fail during initialization, before a session is published.
- Bare `/mcp` preserves existing global semantics.

## 9. Native HTTP E2E probe

### Deliverable

Add `scripts/probe-global-http.mjs`, modeled after
`scripts/probe-global-stdio.mjs`, using the installed MCP SDK's
`StreamableHTTPClientTransport`.

### Probe inputs

- `SVERKLO_HTTP_URL`, default `http://127.0.0.1:8713/mcp`;
- `SVERKLO_PROBE_REPO`, required unless exactly one repo is registered;
- `SVERKLO_PROBE_SYMBOL`, a known symbol in that repo; and
- optional `SVERKLO_PROBE_SECOND_REPO` plus symbol for cross-repo proof.

### Probe sequence

1. connect client A to `?repo=<primary>`;
2. call `list_repos` and assert the primary repo is present;
3. call `status` without `repo` and assert it names the primary repo;
4. call `lookup` without `repo` and assert the known symbol is present;
5. connect client B to the same endpoint;
6. call `lookup` through B;
7. terminate A with `terminateSession()`;
8. assert A's old session ID returns HTTP 404;
9. assert B still calls `lookup`;
10. if a second repo was supplied, explicitly override `repo` and prove a known
    symbol from that repository;
11. close B and exit zero;
12. on failure, print the failed phase and preserve the original error.

### Constraints

- No fixed sleeps.
- No direct access to server internals.
- No filesystem mutation in the basic service probe.
- Never print source contents or secrets.
- The probe must exit non-zero on any failed assertion.

### Acceptance criteria

- The probe passes against a foreground native owner.
- The same probe passes against the systemd service.
- The probe detects the current session-termination leak before its fix.
- The probe proves project affinity without explicit `repo` on normal calls.

## 10. Systemd cutover

### Precondition

Do not touch the installed unit until sections 4–9 pass from the built branch.

### Unit content

Update `/home/gulp/.config/systemd/user/sverklo-owner.service` to run the exact
built checkout under mise:

```ini
[Unit]
Description=Native Sverklo global owner over Streamable HTTP MCP
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/gulp/src/sverklo
Environment=SVERKLO_PROFILE=nav
ExecStart=/usr/bin/mise exec -- node /home/gulp/src/sverklo/dist/bin/sverklo.js serve --transport streamable-http --listen 127.0.0.1:8713
Restart=on-failure
RestartSec=2
TimeoutStopSec=30
KillMode=mixed
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/home/gulp/.sverklo
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
IPAddressDeny=any
IPAddressAllow=localhost

[Install]
WantedBy=default.target
```

Use the built checkout path for this pre-PR deployment so the unit cannot
silently execute the installed `v0.29.2`. After the feature is released, a
separate change may switch `ExecStart` to the installed package.

### Cutover steps

1. `npm run build`.
2. Run the HTTP probe against a foreground owner on an ephemeral port.
3. Save `systemctl --user cat sverklo-owner.service` in the handoff before
   editing.
4. Update the unit atomically.
5. `systemctl --user daemon-reload`.
6. `systemctl --user enable --now sverklo-owner.service`.
7. Verify:
   - `is-enabled`;
   - `is-active`;
   - `status --no-pager`;
   - `journalctl --user -u sverklo-owner.service`;
   - `ss -ltnp` shows only loopback port 8713; and
   - a headerless GET to `/mcp` returns the expected MCP 400 response rather
     than connection refusal.
8. Run `scripts/probe-global-http.mjs`.
9. Restart the unit.
10. Run the probe again.
11. Stop here if either probe fails; do not migrate project configs.

### Rollback

Before editing the unit, preserve its previous content in the implementation
handoff. If native startup fails:

1. disable and stop the unit;
2. restore the previous unit content;
3. `daemon-reload`;
4. do not re-enable the `not-ready` wrapper as a claimed working owner; and
5. restore project stdio entries only from the migration manifest if any were
   already changed.

### Acceptance criteria

- The unit is enabled and active.
- PID command line resolves to the branch's `dist/bin/sverklo.js`.
- No `supergateway` process is in the owner process tree.
- Port 8713 is bound only on `127.0.0.1`.
- Graceful `systemctl --user restart` produces no forced timeout kill.
- E2E passes before and after restart.

## 11. Project MCP configuration migration

### Scope

Inventory real project configs under:

- `/home/gulp/projects`;
- `/home/gulp/src`; and
- `/home/gulp/Vaults`.

Inspect every supported project-scoped configuration surface, not only
`.mcp.json`:

- Claude/shared JSON: `.mcp.json`;
- Cursor JSON: `.cursor/mcp.json`;
- VS Code JSON: `.vscode/mcp.json`;
- Codex TOML: `.codex/config.toml`;
- Copilot JSON: `.copilot/mcp-config.json`; and
- any harness-native MCP file already recognized by `sverklo init`.

Exclude:

- `node_modules`;
- `.git`;
- `.claude/tmp`;
- evaluation outputs, sandboxes, and code snapshots;
- vendored fixtures; and
- backup files.

Only transform the Sverklo entry (`mcpServers.sverklo` in JSON or
`mcp_servers.sverklo` in TOML). Preserve every other entry semantically,
including other MCP servers.

### Migration manifest

Create a machine-readable manifest in the private workspace, not the upstream
checkout:

`/home/gulp/src/sverklo-workspace/docs/http-cutover-manifest.json`

Each row must contain:

```json
{
  "config_path": "/absolute/path/.mcp.json",
  "config_kind": "shared-json|cursor-json|vscode-json|codex-toml|copilot-json",
  "project_root": "/canonical/index/root",
  "registry_name": "name",
  "before_kind": "stdio",
  "after_url": "http://127.0.0.1:8713/mcp?repo=name",
  "disposition": "migrate|already-http|exclude",
  "reason": "..."
}
```

Resolve `project_root` from the existing stdio args relative to the config
directory; do not assume the config directory itself is the indexed root.

### Migration tool

Create a private, repeatable script:

`/home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs`

Modes:

- `--audit`: print the census; write nothing;
- `--dry-run`: print per-file diffs and the manifest; write nothing;
- `--apply`: update only manifest rows marked `migrate`; and
- `--check`: exit non-zero if any in-scope Sverklo stdio entry remains or any
  HTTP URL references an unknown registry name.

The transformed JSON entry is:

```json
{
  "type": "http",
  "url": "http://127.0.0.1:8713/mcp?repo=<url-encoded-registry-name>"
}
```

The transformed Codex TOML entry is:

```toml
[mcp_servers.sverklo]
url = "http://127.0.0.1:8713/mcp?repo=<url-encoded-registry-name>"
```

Use the repository's existing JSON/TOML merge helpers where possible. Do not
implement TOML mutation with regular expressions.

### Ordered steps

1. Run `--audit`.
2. Resolve every existing stdio root.
3. Register missing roots with `sverklo register <absolute-root>`.
4. Re-read `~/.sverklo/registry.json`; record the actual assigned name.
5. Generate the manifest.
6. Human-review the manifest.
7. Run `--dry-run`.
8. Confirm the native service and E2E probe are green.
9. Run `--apply`.
10. Validate every modified JSON and TOML file with the parser used by its
    owning harness.
11. Run `--check`.
12. Restart one Claude/Codex/Cursor client in at least two representative
    projects and execute a repository-local `status` and `lookup`.
13. Commit each project config only in its owning repository. Never create one
    cross-repository commit.

### Special cases

- Preserve the vault Codex configuration that intentionally pins Sverklo to
  `everything-tooling`; migrate its transport only when the harness supports
  the HTTP URL without losing that affinity.
- A config already using `http://127.0.0.1:8713/mcp` must gain the correct
  `?repo=` parameter unless it intentionally wants unscoped global mode.
- If multiple config surfaces in one project define Sverklo, migrate all of
  them or explicitly exclude each one in the manifest; do not leave a hidden
  stdio launcher behind.
- If two config files resolve to the same repository root, they use the same
  registry name.
- If an existing relative arg points to a subdirectory, register that exact
  canonical subdirectory.
- Profiles such as `core` and `nav` cannot vary per client once the owner is
  shared. The service uses `nav`; document this intentional convergence in the
  manifest.

### Acceptance criteria

- `--check` reports zero in-scope stdio Sverklo entries.
- Every migrated URL names a live registry entry whose path matches the
  manifest.
- All migrated JSON and TOML config files parse.
- Other MCP entries are unchanged.
- Two representative real project clients call `status`/`lookup` without an
  explicit `repo`.
- No evaluation fixture or archived snapshot is modified.

## 12. CLI and documentation alignment

### Required updates

1. Update `sverklo serve --help` to omit the meaningless `--global` suffix or
   implement and document it consistently; prefer omission because `serve` is
   inherently global.
2. Update README examples with:
   - bare global endpoint;
   - project-affined `?repo=` endpoint;
   - systemd deployment;
   - the single-owner profile constraint; and
   - migration/rollback instructions.
3. Update `docs/plans/native-global-owner.md` from aspirational wording to the
   final verified lifecycle contract.
4. Remove the "remaining tracer bullet" section only after section 7 lands.
5. Correct the watcher-health statement only after section 5 lands.
6. Document that listener close is initiated before sessions but may quiesce
   after sessions, avoiding the false implication that it is awaited first.
7. Document the E2E probe command rather than freezing transient test counts.

### Acceptance criteria

- CLI help matches accepted flags.
- README examples copy/paste to valid configurations.
- The architecture document contains no claim contradicted by the branch
  review.
- Documentation distinguishes source-level verification from live systemd E2E.

## 13. Implementation sequence and commit boundaries

Implement in this order so each commit is independently reviewable:

1. **`fix: close managed HTTP sessions exactly once`**
   - session registry/managed session;
   - DELETE and transport-close regressions.
2. **`fix: surface watcher failures after readiness`**
   - sticky `Watcher.failure`;
   - watcher/pool regressions.
3. **`fix: make HTTP owner shutdown phases explicit`**
   - listener/session/runtime order;
   - aggregate and deadlock regressions.
4. **`test: prove shared HTTP snapshot publication`**
   - internal runtime constructor;
   - deterministic two-client mutation test.
5. **`feat: add HTTP session repository affinity`**
   - `?repo=`;
   - default/override/isolation tests.
6. **`test: add native global HTTP service probe`**
   - real SDK probe script.
7. **`docs: document native owner production cutover`**
   - README, CLI help, final architecture text.
8. **Host operation, not upstream commit**
   - systemd unit cutover and live verification.
9. **Private workspace commit**
   - migration manifest and migration script.
10. **Per-project commits**
    - only each repository's own HTTP MCP config.

Do not combine lifecycle code, host service mutation, and cross-project config
migration into one commit.

### Acceptance criteria

- Each source commit has focused tests that fail without its production change.
- The branch never contains host-specific unit paths except in deployment
  documentation.
- Host and cross-project mutations occur only after the source verification
  gate.

## 14. Verification matrix

### Focused source checks

```bash
npx vitest run \
  src/server/http-owner-shutdown.test.ts \
  src/server/http-owner-concurrency.test.ts \
  src/server/global-runtime-drain.test.ts \
  src/indexer/watcher.test.ts \
  src/registry/indexer-pool.test.ts \
  src/indexer/indexer-concurrency.test.ts
```

If the concurrency test remains in `http-owner.test.ts`, substitute that path.

### Full source gate

```bash
npx tsc --noEmit
npm run lint
npm run lint:assets
npm run verify:plugin-sync
npm test
npm run build
git diff --check
```

### Live service gate

```bash
systemctl --user is-enabled sverklo-owner.service
systemctl --user is-active sverklo-owner.service
systemctl --user status sverklo-owner.service --no-pager
systemctl --user cat sverklo-owner.service
ss -ltnp
curl -sS -m 3 -i http://127.0.0.1:8713/mcp
node scripts/probe-global-http.mjs
systemctl --user restart sverklo-owner.service
node scripts/probe-global-http.mjs
```

### Configuration gate

```bash
node /home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs --check
```

Also inspect `git diff` separately in every repository modified by migration.

### Acceptance criteria

- Every command in the focused and full source gates exits zero.
- The basic curl probe reaches the MCP server.
- Both E2E runs exit zero.
- The config check exits zero.
- Every modified repository is clean after its own scoped commit.
- No push or PR occurs without explicit approval.

## 15. Final completion audit

Before declaring the work complete, assemble a handoff table with one row for
each requirement:

| Requirement | Authoritative evidence | Result |
|---|---|---|
| session closes exactly once | focused DELETE/race test | pass/fail |
| post-ready watcher failure surfaces | watcher + pool tests | pass/fail |
| shutdown phases are ordered | ordering/deadlock test | pass/fail |
| two HTTP sessions see atomic snapshots | deterministic E2E test | pass/fail |
| project affinity works | URL default/override tests | pass/fail |
| native service owns 8713 | systemd status + process tree + socket | pass/fail |
| service survives restart | E2E before/after restart | pass/fail |
| no project Sverklo stdio remains | migration `--check` | pass/fail |
| real project clients work | two client smoke transcripts | pass/fail |
| source branch is healthy | full source gate | pass/fail |

Completion requires every row to pass. A green unit test suite alone does not
prove the systemd or configuration cutover. An active systemd unit alone does
not prove lifecycle correctness. No single substitute is sufficient.
