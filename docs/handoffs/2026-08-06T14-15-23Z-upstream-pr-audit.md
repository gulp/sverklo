---
author: agent
model: gpt-5
type: handoff
vx_review: unreviewed
created: 2026-08-06
updated: 2026-08-06
sessions:
  - 019fd763-5553-7450-b1d7-6c5270742773
repos:
  - /home/gulp/src/sverklo
  - /home/gulp/shower-thoughts/frog
---
# HANDOFF SUMMARY

## 1) Mission State

- Current objective: preserve the sverklo graph-reference implementation and assess a clean upstream PR opportunity while proving it works against frog.
- Current status: implementation is uncommitted on `feat/complete-uncovered-reference-graph`; live integration against frog passed; upstream contribution-policy and issue/discussion audit is complete enough for PR planning.
- Definition of done: isolate a minimal upstream-compatible commit series, rebase or apply it onto upstream `main`, run upstream CI-equivalent checks, and only then decide whether to open a PR; do not push to the maintainer repository without explicit authorization.
- Immediate next best action: inspect the uncommitted diff and split graph-only changes from fork/local configuration, then validate the graph series from a clean `upstream/main` worktree.

## 2) Stable Context (carry forward)

- Sverklo checkout: `/home/gulp/src/sverklo`; branch `feat/complete-uncovered-reference-graph`; local `upstream/main` and GitHub API both report `fd90c186d355c3b14032b315328399d7b58b4faa` as upstream `main`.
- Sverklo remotes: `origin=https://github.com/gulp/sverklo.git`; `upstream=https://github.com/sverklo/sverklo.git`. Network DNS made `git ls-remote upstream` fail once, but authenticated `gh api` worked and confirmed the upstream SHA.
- Frog checkout: `/home/gulp/shower-thoughts/frog`; it contains extensive shared/staged/untracked work. Do not clean, reset, or stage frog files. Its local AGENTS/CLAUDE instructions require `make verify` as the authoritative runner and require inspecting `result.json`; an attempted run was user-aborted before authoritative result inspection.
- Preserve unrelated local files: sverklo `.mcp.json` and `.beads/`; frog’s existing staged/untracked files. The graph implementation files are the intended work surface.
- Graph schema: `symbol_refs` owns `source_file_id`, nullable `source_chunk_id`, `target_name`, and absolute `line`; file-only rows are reported as `chunk_type: "file-range"`.
- Graph implementation files: `src/storage/database.ts`, `src/storage/symbol-ref-store.ts`, `src/indexer/reference-coverage.ts`, `src/indexer/reference-indexing.ts`, `src/indexer/indexer.ts`, `src/server/tools/find-references.ts`, `src/search/investigate.ts`, plus tests and docs.
- Upstream contribution policy evidence: no `CONTRIBUTING.md` exists at root or `.github/`; no explicit AI-generated-code or AI-disclosure rule was found in upstream `README.md` or `CLAUDE.md`. README directs missing questions to open an issue and has a “From source (contributors / custom builds)” section. Treat AI acceptance as unconfirmed; disclose AI assistance and ask the maintainer before opening a PR.
- Upstream channels: repository has issues and Discussions enabled. Current open issues are #82 (Glama listing/quality-score ownership; identity-sensitive maintainer task) and #85 (external proof-receipt sprint). Discussions #78 is tool-profile feedback, #79 is proof-receipt show-and-tell, and #86 is a proof sprint. These do not establish Discussions as the code-PR channel; code should use a PR after an issue/maintainer alignment, while Discussions are appropriate for feedback/proof/design questions.
- Upstream CI workflow `.github/workflows/ci.yml` runs Node 24 on Ubuntu, Windows, and macOS; `npm ci`, `npm run build`, `npm run lint:assets`, and `npm test`. Install-smoke also packs and installs the tarball and runs `sverklo --version` plus doctor/MCP regression checks.

## 3) Progress So Far (what happened)

- Reviewed five fresh-eyes passes over the graph changes: schema/migration, indexing transactions, graph/API consumers, edge/test quality, and performance/final verification.
- Fixed full-index atomicity: deletions and embedding-fingerprint writes now share the commit boundary; failed embedding no longer deletes missing-file records or stamps a first-run fingerprint. Added rollback/fingerprint tests.
- Fixed `refs exact:false`: FTS substring matching now has a matching escaped substring graph query through `SymbolRefStore.getImpactContaining`; added file-range substring coverage and wildcard-escaping tests.
- Full sverklo suite passed after fixes: 97 test files passed, 768 tests passed, 1 skipped. `npm run lint`, `npm run build`, and `git diff --check` passed.
- Built current sverklo artifacts under `dist/src/` and ran a real temporary-index integration against frog with `rootPath=/home/gulp/shower-thoughts/frog`; index reported 117 files and 875 chunks.
- Frog live graph proof returned 13 `createWorkspaceLock` rows, including file-range calls at `test/scheduler.test.mjs:238` and `:240`; both `refs` and `impact` exposed them. A second live run proved `refs exact:false` returned both file-range lines.
- Frog status hash before and after the live read-only proof was identical: `acf6b28d8511651b4e744f3da117e0793c596ff436566ce91f02fdb2a7d946f7`. Temporary SQLite indexes were under `/tmp` and removed.
- Upstream issue sweep via `gh api`: 2 open issues (#82 and #85), 0 open PRs, recent merged Java fix is PR #84 for closed issue #83. Upstream main SHA is `fd90c186d355c3b14032b315328399d7b58b4faa`.

## 4) Effective Strategies (helpful)

- Strategy: run the current sverklo build with an explicit `rootPath` and a database path outside the target repo. Why it worked: it exercises real parsing, SQLite migration, embeddings, graph storage, and tool formatting without mutating the target checkout. Where to reuse it: proving any sverklo change against frog or another fixture repo.
- Strategy: assert both graph rows and rendered `refs`/`impact` output. Why it worked: a database count alone could pass while an API consumer drops nullable file-range provenance. Where to reuse it: every graph/API change.
- Strategy: verify untouched-repo status with a before/after `git status --porcelain=v1 --untracked-files=all | sha256sum`. Why it worked: it detects any accidental target-repo mutation without staging or normalizing the shared worktree. Where to reuse it: no-write integration proofs.
- Strategy: use GitHub API for authoritative issue, PR, repository, workflow, and Discussion metadata when rendered GitHub pages are incomplete. Why it worked: it exposed exact issue states, workflow matrices, missing contribution files, and Discussion categories/bodies. Where to reuse it: upstream audit and PR readiness checks.
- Strategy: treat a result as proven only when the actual artifact is checked: full test summary, build/lint output, live tool lines, and status hash. Why it worked: earlier harness mistakes (wrong `dist` path and literal `\\n` fixture text) were caught instead of misreported as product failures. Where to reuse it: all integration claims.

## 5) Pitfalls and Anti-Patterns (harmful)

- Pitfall: assume `dist/indexer/indexer.js` is the build output. Why it failed: this package emits under `dist/src/`. How to avoid it next time: inspect `tsconfig.json`/`package.json` before importing built modules.
- Pitfall: embed `\\n` in shell-quoted JavaScript fixture code. Why it failed: the fixture became one physical line and falsely showed one reference. How to avoid it next time: use `String.fromCharCode(10)` or a real temporary fixture file and assert physical line count.
- Pitfall: treat an incomplete Codex handoff scan with an empty ledger as proof that no handoff exists. Why it failed: the detector reported 1039 opaque write-capable records and explicitly marked the scan incomplete. How to avoid it next time: route to the summarizer and record the honest degradation.
- Pitfall: use a broad `make verify` result without reading frog `result.json`. Why it failed: Make normalizes failures and the run was user-aborted before final evidence. How to avoid it next time: inspect the printed result path and `run_finalized` before claiming frog verification.
- Pitfall: use the fork’s full HTTP/config seam as the upstream PR unit. Why it is risky: local/fork changes can create unrelated conflicts and a maintainer cannot review a broad seam migration as a focused graph fix. How to avoid it next time: isolate only graph schema/indexing/store/consumer changes and revalidate against upstream `main`.

## 6) Open Loops

- Question / issue: Is AI-assisted or AI-generated code accepted in upstream PRs? Blocking reason: no explicit policy was found in root/.github contribution files or README/CLAUDE guidance. Suggested next probe: ask the maintainer in an issue or Discussion before opening the PR; disclose AI assistance in the PR description.
- Question / issue: Which graph changes are cleanly applicable to upstream `main`? Blocking reason: implementation is still uncommitted and local branch has shared changes. Suggested next probe: create a separate worktree from `upstream/main`, apply only graph files, run the upstream CI-equivalent matrix locally, and inspect conflicts.
- Question / issue: Does upstream want the uncovered-reference graph as a feature PR or a design issue first? Blocking reason: open issues are marketing/proof work, not graph engineering. Suggested next probe: open a concise technical issue or Discussion with frog reproduction, then request maintainer direction before PR.
- Question / issue: Can the HTTP-server seam be excluded from the PR? Blocking reason: fork history contains native Streamable HTTP owner/cutover work, but current graph changes touch only the refs consumer and investigate consumer. Suggested next probe: compare `git diff --name-only` for the isolated graph series against upstream and keep HTTP/config files out.
- Question / issue: Frog’s authoritative `make verify` result remains unknown. Blocking reason: the user aborted the run before `result.json` inspection. Suggested next probe: run `make verify` in frog only if needed, then inspect its exact result path and `run_finalized` event.

## 7) Decision Ledger

- Decision: do not change frog during integration proof. Rationale: user explicitly required no changes; temporary sverklo index data was placed under `/tmp`. Tradeoff accepted: live proof takes longer because frog is indexed from scratch.
- Decision: do not push to upstream or maintainer repositories. Rationale: user asked to prepare/discuss an opportunity, not publish it, and prior instructions prohibited maintainer pushes. Tradeoff accepted: PR readiness remains local until explicit authorization.
- Decision: treat graph implementation as the likely upstream PR candidate, not HTTP seam work. Rationale: it addresses a concrete frog reproduction and is separable by file/API boundaries. Tradeoff accepted: a clean worktree/rebase is required before claiming mergeability.
- Decision: treat Discussions as feedback/proof/design channels, not evidence of a preferred code-contribution path. Rationale: current Discussions are categories “General” and “Show and tell”; issue templates and merged PR history are the concrete engineering path. Tradeoff accepted: ask maintainer before choosing issue versus Discussion for the proposal.
- Decision: report AI policy as unconfirmed rather than infer acceptance from an AI-focused project. Rationale: no explicit policy text was found. Tradeoff accepted: obtain maintainer confirmation before PR authorship disclosure is finalized.

## 8) Delta Update (for memory/playbook)

### Helpful (+)

- [live-proof] : Index the target repository with sverklo while placing the SQLite database outside the target, then assert graph rows and rendered tool output (count: 1)
- [upstream-audit] : Use gh API for exact issue, PR, workflow, repository, and Discussion state when rendered GitHub pages are incomplete (count: 1)
- [no-write] : Compare before/after porcelain-status hashes around read-only integration runs (count: 1)
- [pr-scope] : Isolate graph schema/index/store/API files from fork-specific HTTP/config seams before preparing an upstream PR (count: 1)

### Harmful (-)

- [harness] : An incomplete Codex handoff scan with opaque write records cannot prove that no handoff exists (count: 1)
- [fixture] : Shell-quoted JavaScript newline escapes can create one-line fixtures and invalidate line-based integration evidence (count: 1)
- [verification] : Make’s normalized exit alone is insufficient for frog; inspect result.json and run_finalized evidence (count: 1)
- [upstream-policy] : An AI-focused repository does not establish that AI-generated contributions are permitted (count: 1)

## 9) Next-Agent Brief

- Read first: this handoff, `/home/gulp/src/sverklo/docs/plans/complete-uncovered-reference-graph.md`, the current `git status`, and upstream `main` SHA `fd90c186d355c3b14032b315328399d7b58b4faa`.
- Ignore: frog’s unrelated staged/untracked files, sverklo `.mcp.json`, `.beads/`, and any temptation to reset or clean shared state.
- Try first: build a clean temporary worktree from upstream `main`, apply only the graph implementation and tests, then run `npm ci`, `npm run build`, `npm run lint:assets`, and `npm test`; compare the resulting diff for HTTP-seam contamination.
- Success looks like: a minimal graph PR candidate with a clean upstream-main diff, CI-equivalent checks passing, a maintainer-confirmed AI contribution policy, and no push performed until explicitly authorized.
