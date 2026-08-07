---
author: agent
model: GPT-5
type: handoff
vx_review: unreviewed
created: 2026-08-07
updated: 2026-08-07
sessions:
  - 019fd763-5553-7450-b1d7-6c5270742773
repos:
  - /tmp/sverklo-upstream-graph-review
  - /home/gulp/src/sverklo
  - /home/gulp/src/sverklo-workspace
  - /home/gulp/shower-thoughts/frog
  - /home/gulp/src/wezterm
---
# HANDOFF SUMMARY

## 1) Mission State

- Current objective: Prepare and route the upstream graph-reference contribution.
- Current status: Graph implementation and verification are complete. The fork branch is pushed, and the maintainer-routing comment is posted. No upstream PR has been opened.
- Definition of done: Maintainer chooses issue-first or direct PR; if direct PR is requested, open it from the fork branch with the prepared title/body and explicit AI disclosure.
- Immediate next best action: Monitor Discussion #79 for maintainer response; do not open a PR until the maintainer indicates the preferred route.

## 2) Stable Context (carry forward)

- Implementation worktree: `/tmp/sverklo-upstream-graph-review`.
- Branch: `pr/complete-graph-references-upstream`, based directly on `upstream/main` at `fd90c18`.
- Fork remote: `https://github.com/gulp/sverklo.git`; upstream remote: `https://github.com/sverklo/sverklo.git`.
- Pushed fork branch: `https://github.com/gulp/sverklo/tree/pr/complete-graph-references-upstream`.
- Latest receipt-only commit: `34386d0 docs(graph): refine upstream contribution receipt`.
- Graph scope: file-owned symbol references cover source outside retrieval chunks; `source_file_id` is required and `source_chunk_id` is nullable.
- Schema scope: data version 11; legacy symbol-reference migration runs on database open and rejects unresolved legacy source chunks.
- Safety boundary: exclude fork HTTP/runtime, authentication, secrets, deployment, and upstream repository mutations.
- AI disclosure: development used the OpenAI Codex harness with the GPT-5 model.

## 3) Progress So Far (what happened)

- Inspected the graph/indexer/storage/search/migration implementation and tests before editing.
- Confirmed the candidate branch is an ancestor of `upstream/main` and changed only graph-related implementation, tests, schema/migration, and the contribution receipt.
- Implemented uncovered-range reference extraction, file ownership, nullable chunk provenance, public reference lookup, and chunk-dependent investigation guards.
- Added transactional schema migration and tests for migration failure, malformed spans, wildcard escaping, rollback, and fixture-level performance.
- Added atomic full-index and incremental replacement. This remains in scope because references are staged during chunk replacement; an embedding failure must roll back the entire replacement to avoid an incomplete graph.
- Ran required checks successfully: `npm run build`, `npm run lint`, `npm run lint:assets`, and `git diff --check`.
- Ran the focused graph/migration/search suite successfully: 4 files and 19 tests passed.
- Ran the full serial suite with host execution and the installed model: 97 files, 765 passed, 1 skipped. The optional performance-enabled run passed 766 tests.
- Revised the complete receipt manually to remove formulaic wording, confirmed no em dashes remain, and documented migration failure behavior and atomicity rationale.
- Committed the receipt revision as `34386d0` and verified the same SHA on the fork remote.
- Posted the approved maintainer-routing comment to Discussion #79: `https://github.com/sverklo/sverklo/discussions/79#discussioncomment-17927204`.

## 4) Effective Strategies (helpful)

- Run verification from the isolated upstream-based worktree; it prevents fork runtime changes from entering the contribution.
- Use `HOME=/home/gulp` with host execution for the baseline suite when the optional model and subprocess tests are required.
- Use `HOME=/tmp/sverklo-test-home` for sandbox-safe focused tests when host data should not be touched.
- Treat serial Vitest as the final gate; parallel execution previously suffered host-contention setup timeouts.
- Verify fork publication with `git ls-remote --heads origin pr/complete-graph-references-upstream` after pushing.
- Use the receipt to keep the PR scope, migration risk, test evidence, and AI disclosure explicit.

## 5) Pitfalls and Anti-Patterns (harmful)

- Do not push to `upstream`; only push the approved branch to `gulp/sverklo`.
- Do not open a PR before the maintainer responds to Discussion #79 unless the user explicitly changes that routing decision.
- Do not treat sandbox `spawnSync ... EPERM` failures as product regressions; rerun subprocess-heavy tests with host execution.
- Do not treat missing `node_modules` build failures as code failures; install locked dependencies in the ignored worktree first.
- Do not claim migration is always transparent; unresolved legacy rows intentionally make database initialization fail.
- Do not describe atomic replacement as unrelated cleanup; it protects graph consistency during reference replacement.

## 6) Open Loops

- Question / issue: Will the maintainer prefer an issue first or a direct focused PR?
  Blocking reason: The routing comment asks for this choice; no response has been recorded yet.
  Suggested next probe: Check Discussion #79 and acknowledge any maintainer reply.
- Question / issue: Should the PR body include the fork branch preview link?
  Blocking reason: The branch is available and linked in the Discussion comment; final PR format depends on maintainer routing.
  Suggested next probe: Include the branch link and exact title when opening the PR.
- Question / issue: Should the receipt-only commit be included in the eventual PR?
  Blocking reason: It documents contribution routing, migration risk, performance evidence, and AI disclosure, but maintainers may prefer it as supporting documentation.
  Suggested next probe: Keep it available unless the maintainer asks for a narrower PR diff.

## 7) Decision Ledger

- Decision: Use `fix(graph): index references outside retrieval chunks` as the PR title.
  Rationale: It states the externally visible defect without introducing storage terminology.
  Tradeoff accepted: The title does not describe file provenance, which belongs in the body.
- Decision: Post the shortened bug-first comment to Discussion #79 before opening a PR.
  Rationale: The repository routes proof and correction reports there and the maintainer's preferred contribution path was unknown.
  Tradeoff accepted: PR submission waits for maintainer routing.
- Decision: Keep atomic replacement in the graph change.
  Rationale: Reference rows are written during file replacement, so embedding failure must roll back chunks and references together.
  Tradeoff accepted: The PR has a broader transactional diff, but the behavior is required for graph consistency.
- Decision: Reject unresolved legacy reference rows during automatic database-open migration.
  Rationale: Silent dropping or guessed ownership would corrupt graph provenance.
  Tradeoff accepted: An affected existing database fails initialization until repaired or restored.
- Decision: Disclose OpenAI Codex and GPT-5 assistance.
  Rationale: The repository has no documented AI contribution policy and transparent review attribution is safer.
  Tradeoff accepted: Human review must be stated only for evidence actually reviewed.

## 8) Delta Update (for memory/playbook)

### Helpful (+)

- [scope] : Keep the upstream contribution on an isolated branch and exclude fork runtime changes (count: 4)
- [verification] : Use host execution and the installed model for the full subprocess-heavy serial suite (count: 3)
- [testing] : Treat the serial Vitest run as the release gate when parallel runs hit host contention (count: 3)
- [contribution] : Verify the pushed fork branch with `git ls-remote` before linking it to maintainers (count: 2)
- [disclosure] : State the exact OpenAI Codex harness and GPT-5 model in contribution material (count: 2)

### Harmful (-)

- [sandbox] : Missing dependencies and subprocess permissions can produce misleading build and test failures until the environment is corrected (count: 3)
- [git] : Shared worktree metadata may require escalated host execution for staging and committing (count: 2)
- [routing] : A local branch must not be linked as a remote preview until it has been pushed to the fork (count: 2)

## 9) Next-Agent Brief

- Read `/home/gulp/src/sverklo/docs/handoffs/2026-08-07T00-16-01Z-graph-pr-routing.md` and `/home/gulp/src/sverklo/docs/graph-reference-upstream-pr.md` first.
- Ignore `/home/gulp/src/sverklo` runtime/guard changes; they are outside the upstream graph contribution.
- Check Discussion #79 for a maintainer response before taking external action.
- If direct PR submission is requested, use title `fix(graph): index references outside retrieval chunks`, the prepared body, fork branch `gulp/sverklo:pr/complete-graph-references-upstream`, and the explicit GPT-5 disclosure.
- Do not push to `sverklo/sverklo`, open unrelated issues, or alter authentication, secrets, deployment, or HTTP/runtime code.
