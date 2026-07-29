---
author: agent
model: gpt-5
type: handoff
vx_review: unreviewed
created: 2026-07-29
updated: 2026-07-29
sessions:
  - 019fafa2-8428-7693-95f1-1aa65c669d5b
repos:
  - /home/gulp/src/sverklo
  - /home/gulp/src/sverklo-workspace
  - /home/gulp/Vaults/everything
---

# HANDOFF SUMMARY

## 1) Mission State

- Current objective: Finish and document the native global Streamable HTTP owner on branch `feat/native-streamable-http-owner`, preserving upstream style and a PR-ready fork.
- Current status: The branch includes seven committed tracer-bullet commits through `f1535b9`. Active-handler draining, loopback Origin validation, and focused regressions are implemented and fully verified but remain uncommitted. The requested `docs/plans/` design and README/documentation sweep remain open.
- Definition of done: Commit the scoped lifecycle hardening, write a present-tense architecture plan under `docs/plans/`, update README and affected current-state documentation from live implementation, run documentation and code verification, and leave the branch clean without pushing or opening a PR.
- Immediate next best action: Review the four uncommitted lifecycle files, commit them as one scoped fix, then perform the documentation sweep against `bin/sverklo.ts --help`, `src/server/http-owner.ts`, `src/server/mcp-server.ts`, `src/registry/indexer-pool.ts`, `src/indexer/watcher.ts`, and `src/indexer/indexer.ts`.

## 2) Stable Context (carry forward)

- Fork: `/home/gulp/src/sverklo`; upstream remote tracks `sverklo/sverklo`; branch: `feat/native-streamable-http-owner`.
- Never push or open a PR without explicit human direction. The user says PR actions stay human-in-the-loop.
- Keep personal/session notes outside the upstream checkout. `/home/gulp/src/sverklo-workspace` is the private planning repository. Formal project architecture documentation requested by the user belongs under upstream `docs/plans/`.
- Upstream coding rules: smallest correct change; match style, naming, layout, and error handling; no unrelated cleanup; focused failing test first when practical; report exact verification.
- The public interfaces `GlobalRuntime`, `GlobalSession`, and `GlobalOwner` remain unchanged. Factory-created runtimes use a private `WeakMap` operation tracker; externally supplied `GlobalRuntime` implementations retain their existing behavior.
- Global sessions each own an SDK `Server` and transport. A factory-created global runtime owns one shared `IndexerPool`. The pool owns one `Indexer`, one watcher, and one serialized mutation queue per repository.
- File-level `reindexFile()` computes embeddings before a single SQLite transaction publishes structural rows, graph edges, and embeddings. Reads see the old complete snapshot until publication.
- Chokidar events are advisory and have no supported all-events-observed fence. The existing HTTP integration test proves eventual watcher behavior on the test platform; it does not establish portable event counts, names, latency, or delivery.
- SDK 1.29.0 starts independent handler promise chains. Session close aborts handler signals but does not await handler completion. Factory runtime close therefore tracks and drains active global tool handlers before closing the shared pool.
- Native HTTP binds to `127.0.0.1`, defaults to port `8713` and path `/mcp`, accepts absent Origin headers, accepts canonical HTTP/HTTPS origins for `localhost`, `127.0.0.1`, and `[::1]`, and rejects malformed or non-loopback origins with HTTP 403.
- The CLI entry is `sverklo serve`; `--transport` defaults to `streamable-http`; `--listen` defaults to `127.0.0.1:8713`; only `127.0.0.1:<port>` is accepted. Port `0` is accepted for ephemeral test binding.
- Installed versions at verification time: Node `v25.9.0`, `@modelcontextprotocol/sdk@1.29.0`, `chokidar@4.0.3`, and `vitest@3.2.4`. Treat these as handoff evidence, not durable documentation.

## 3) Progress So Far (what happened)

- Built native global Streamable HTTP ownership across commits `f119441`, `ffdb62b`, `debea56`, `b8152e9`, `5284938`, `b923673`, and `f1535b9`.
- Split shared runtime lifetime from per-protocol session lifetime. Each HTTP initialization creates a session while all sessions share one owner-scoped runtime.
- Added repository watcher ownership and repository-scoped mutation serialization in `IndexerPool`.
- Added atomic single-file reindex publication and regression coverage for success and embedding failure.
- Performed a full-file fresh-eyes review across every branch-modified source file. Fixed watcher error propagation, startup cleanup, session/owner idempotency, aggregate shutdown errors, HTTP initialization cleanup, temp-directory cleanup, and probe cleanup.
- Ran `relay-to-chatgpt` on SDK and chokidar contracts. Read the full 648-line export and verified its central claims against installed package source, the MCP specification, Node documentation, and cited GitHub issues.
- Verified two branch gaps from that research: active tool handlers were aborted but not drained before pool close, and Origin validation was absent.
- Created lifecycle beads `bd-wge` with children `bd-wge.1`, `bd-wge.2`, and `bd-wge.3`; closed all four after verification. The checkout has no `.beads/` directory, so these records live in the `br` database selected by its environment and do not appear in `git status`.
- Implemented a private operation tracker in `src/server/mcp-server.ts`. Runtime close sets admission to closing, awaits the active-operation snapshot with `Promise.allSettled`, then closes `IndexerPool`. New calls reject with `Global runtime is closing`.
- Implemented strict loopback Origin validation in `src/server/http-owner.ts` before session lookup or initialization.
- Added `src/server/global-runtime-drain.test.ts` and expanded `src/server/http-owner-shutdown.test.ts`.
- Final verification on the uncommitted tree passes: `npx tsc --noEmit`, `npm run lint`, `npm test` with 102 test files and 770 passing tests plus 1 skipped, and `npm run build`.
- `git diff --check` passes after removing whitespace introduced by a mechanical indentation pass.

## 4) Effective Strategies (helpful)

- Strategy: Verify inherited claims against live branch state, installed package source, and exact issue bodies. Why it worked: It separated supported contracts from plausible research prose and exposed the SDK drain gap. Where to reuse it: Any lifecycle or concurrency decision involving MCP SDK or chokidar.
- Strategy: Keep lifecycle tracking private to factory-created runtimes. Why it worked: It adds shutdown depth without widening or breaking the exported `GlobalRuntime` interface. Where to reuse it: Owner-managed behavior that external adapters do not need to learn.
- Strategy: Split watcher eventuality from deterministic publication/concurrency proofs. Why it worked: Chokidar provides no event fence, while application-owned transaction and operation seams are deterministic. Where to reuse it: The next concurrent mutation tracer bullet.
- Strategy: Use real SDK clients and transports in lifecycle tests while mocking only the repository/indexing seam. Why it worked: It verifies request dispatch and response correlation without expensive indexing. Where to reuse it: Shutdown, admission, and multi-session regressions.
- Strategy: Run focused tests before the full suite and build. Why it worked: Fixture defects surfaced quickly, then the broad gate confirmed no cross-file regressions. Where to reuse it: Every subsequent branch slice.

## 5) Pitfalls and Anti-Patterns (harmful)

- Pitfall: Treating SDK `Server.close()` as a handler drain. Why it failed: SDK 1.29.0 aborts signals and suppresses responses but does not await handler promises. How to avoid it: Track application operations and drain them before shared resources close.
- Pitfall: Treating chokidar timing or event shape as a transaction boundary. Why it failed: `awaitWriteFinish` polls size, atomic normalization coalesces events, and platform delivery is not guaranteed. How to avoid it: Assert eventual watcher integration separately from deterministic repository publication.
- Pitfall: Trusting research citations by title. Why it failed: SDK issue 243 did not support the response-routing claim attributed to it. How to avoid it: Fetch issue bodies and comments and mark claims verified, contradicted, or unverifiable.
- Pitfall: Running Vitest inside the restricted sandbox. Why it failed: Vite writes temporary configuration under `node_modules/.vite-temp`, which is read-only in the sandbox. How to avoid it: Run the same command with approved write access inside the designated fork.
- Pitfall: Bulk-indent a wrapped handler without stripping blank-line whitespace. Why it failed: The mechanical pass inserted trailing spaces that `git diff --check` caught. How to avoid it: Run `git diff --check` immediately after mechanical formatting.
- Pitfall: Assume `br` uses a repo-local `.beads/` store. Why it failed: This checkout has no `.beads/`, and `br` selected an external database containing unrelated imported epics. How to avoid it: Inspect `pwd`, `.beads/`, and `br list` before assuming bead records are git-visible.

## 6) Open Loops

- Issue: The lifecycle hardening is verified but uncommitted. Blocking reason: The user requested a handoff at the checkpoint. Suggested next probe: Run `git diff -w`, reread the four touched files, then create a scoped commit including `src/server/mcp-server.ts`, `src/server/http-owner.ts`, `src/server/http-owner-shutdown.test.ts`, and `src/server/global-runtime-drain.test.ts`.
- Issue: The requested elegant design document under `docs/plans/` is not written. Blocking reason: Concrete lifecycle fixes took precedence. Suggested next probe: Write a present-tense plan that distinguishes current implementation from remaining tracer-bullet verification and avoids claiming generation/reconciliation support.
- Issue: README and affected documentation do not describe the native HTTP owner. Blocking reason: Documentation work is pending. Suggested next probe: Verify `node dist/bin/sverklo.js --help`, `node dist/bin/sverklo.js serve --help`, and source defaults, then document current global stdio and Streamable HTTP workflows.
- Issue: `docs/index-format.md` contains substantial unrelated stale claims, including `better-sqlite3`, `watchpoints`, tree-sitter-only parsing, lockfiles, and obsolete paths. Blocking reason: A full correction risks expanding beyond the native-owner scope. Suggested next probe: Correct every affected concurrency/incremental-update claim and either fix demonstrably stale adjacent facts or explicitly bound the documentation diff.
- Issue: The next tracer bullet does not yet prove two HTTP sessions reading during an in-flight repository mutation. Blocking reason: Chokidar cannot provide a deterministic event fence. Suggested next probe: Block the application-owned `reindexFile` publication seam, issue reads through two sessions, assert the old complete snapshot, release publication, then assert the new snapshot; keep watcher eventuality in its separate existing test.
- Issue: Active handlers that never settle cause honest shutdown to wait indefinitely. Blocking reason: No timeout or forced interruption contract is requested. Suggested next probe: Preserve this behavior unless a concrete operational requirement justifies a bounded shutdown policy.

## 7) Decision Ledger

- Decision: One global runtime owns the repository pool; each protocol connection owns one session. Rationale: Shared expensive indexing state and isolated SDK/session state have different lifetimes. Tradeoff accepted: Session creation remains lightweight but explicit.
- Decision: Repository mutations serialize per repository, not globally. Rationale: It protects one SQLite/indexer/embedder instance without reducing cross-repository concurrency. Tradeoff accepted: Same-repository writes queue behind long mutations.
- Decision: File reindex publication is atomic after embeddings complete. Rationale: Readers never observe structural rows without matching embeddings. Tradeoff accepted: Readers retain the old snapshot during embedding latency.
- Decision: Factory runtime close drains active global tool handlers before pool close. Rationale: SDK close aborts but does not drain application work. Tradeoff accepted: A non-cooperative handler can extend shutdown indefinitely.
- Decision: Operation tracking remains private and does not change `GlobalRuntime`. Rationale: Public and custom runtime implementations keep their existing interface. Tradeoff accepted: Custom runtimes do not receive factory-owned draining automatically.
- Decision: Origin validation uses the fixed loopback deployment model. Rationale: `sverklo serve` binds only to `127.0.0.1` and exposes no origin configuration. Tradeoff accepted: Non-loopback browser origins require a later explicit product decision rather than permissive defaults.
- Decision: Do not add index generations or watcher reconciliation in this slice. Rationale: The current problem is handler draining and deterministic visibility testing; a generation interface is speculative. Tradeoff accepted: Watcher delivery remains eventual and repair relies on explicit reindexing.

## 8) Delta Update (for memory/playbook)

### Helpful (+)

- [ground-truth] : Verify lifecycle claims against installed dependency source because transport documentation does not define application handler draining (count: 2)
- [module-depth] : Keep owner-only concurrency bookkeeping private when the existing exported runtime interface already supplies the correct caller contract (count: 1)
- [testing] : Separate nondeterministic watcher integration from deterministic application publication and concurrency proofs (count: 2)
- [verification] : Run focused regressions before type-check lint full tests and production build, then inspect the final diff with whitespace checks (count: 2)
- [research] : Fetch cited issue bodies and comments before accepting a fluent external research claim (count: 1)

### Harmful (-)

- [shutdown] : Treating transport close as an active-handler drain can close shared resources under still-running application work (count: 1)
- [watchers] : Treating filesystem event timing count or shape as a portable correctness contract creates flaky and platform-specific tests (count: 2)
- [sandbox] : Running Vite-based tests without fork write access fails on node_modules temporary configuration writes rather than product code (count: 2)
- [coordination] : Assuming br records are repository-local without checking for a .beads directory can place work in an external issue database (count: 1)
- [formatting] : Mechanical indentation can create whitespace-only churn and trailing spaces unless the diff is checked immediately (count: 1)

## 9) Next-Agent Brief

- Read first: `git status`, `git diff -w`, `src/server/mcp-server.ts` around `createGlobalRuntime` and the global `CallToolRequestSchema` handler, `src/server/http-owner.ts`, and both lifecycle test files.
- Ignore: The unrelated `bd-1dd`, `bd-352`, and other imported epics shown by `br list`; the relevant completed bead family is `bd-wge`.
- Try first: Commit the verified lifecycle slice without modifying behavior, then create the current-state documentation plan and README/reference updates from live CLI/source evidence.
- Success in the next turn: The lifecycle commit is scoped and clean; documentation describes only shipped global stdio and loopback Streamable HTTP behavior in present tense; the plan clearly marks remaining implementation work without presenting it as current support; all verification passes; no push or PR occurs.
