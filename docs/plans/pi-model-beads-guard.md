# Plan: Model-Aware Pi/Beads Work Guard

## Goals and non-goals

Build a guardrail for `pi-coding-agent` sessions so the runtime model is the
authority for selecting and claiming Beads work. A session running `glm-5.2`
may claim only beads assigned to `glm-5.2`; the same rule applies to
`deepseek-v4-flash`.

Non-goals:

- Do not replace Beads as the status/dependency source of truth.
- Do not infer model identity from prompt text.
- Do not change Beads dependency semantics.
- Do not expose prompts, source contents, secrets, or private paths in audit
  events.
- Do not treat process or VM isolation as authorization: containment is an
  optional defense-in-depth layer, while the host-side guard remains the
  authority for model identity and Beads mutations.

## 1. Canonical model identity

### Deliverables

Create one normalization function mapping provider/model metadata to these exact
assignee IDs:

```text
glm-5.2
deepseek-v4-flash
```

Unknown or ambiguous identities must be rejected.

### Constraints

- Beads `assignee` values must exactly equal canonical IDs.
- Pi runtime metadata is authoritative when available.
- Environment variables and user-provided names are advisory only.
- Model changes invalidate cached authorization.

### Acceptance criteria

- Both supported models normalize deterministically.
- Unknown providers, missing IDs, malformed IDs, and aliases fail closed.
- A model switch produces a new authorization decision.
- Unit tests cover every normalization and rejection path.

## 2. Pi extension authority

### Deliverables

Create a Pi extension that reads `ctx.model`, observes `model_select`, registers
`beads_ready_for_model`, `claim_bead`, `release_bead`, and `bead_status` tools,
shows the active canonical model, and supports interactive and RPC modes.

### Constraints

- Re-read the current model for every authorization-sensitive operation.
- Do not authorize from a cached startup value.
- RPC mode returns structured errors rather than requiring TTY UI.

### Acceptance criteria

- The extension reports the actual active model.
- Switching models immediately changes eligible work.
- Unsupported models produce explicit fail-closed errors.
- Interactive and RPC tests enforce equivalent authorization.

## 3. Model-filtered ready work

### Deliverables

Implement `beads_ready_for_model()` by running `br ready --json` and filtering
exact `assignee == current_model_id`. Return `id`, `title`, `priority`,
`status`, `assignee`, `blocked_by`, and `parent`. Separate eligible, blocked,
unassigned, and other-model work.

### Constraints

- Never present another model's bead as claimable.
- Never hide dependency blockers.
- Parse JSON only; do not scrape human-formatted output.
- Malformed output fails closed.

### Acceptance criteria

- Only exact assignee matches are claimable.
- Other-model beads are visibly non-claimable.
- Blocked beads list blocking IDs.
- Empty results distinguish no assignment from all work being blocked.
- JSON and subprocess failures have actionable diagnostics.

## 4. Guarded claiming

### Deliverables

Implement `claim_bead(id)` as:

1. Read the current Pi model.
2. Run `br show <id> --json`.
3. Verify the bead is open, assigned to the current model, and unblocked.
4. Run `br update <id> --claim --actor <canonical-model-id> --json`.
5. Re-read the bead and verify the postcondition.

### Constraints

- Never overwrite another assignee.
- Revalidate immediately before mutation.
- Retry only known-safe reads or idempotent operations.
- A failed postcondition is an operational error, not success.

### Acceptance criteria

- Correctly assigned open beads claim successfully.
- Wrong-model, blocked, closed, and already-claimed beads are rejected.
- Concurrent claims have one winner and one explicit conflict.
- Successful claims are verified with a second `br show --json`.
- The actor is always the canonical runtime model ID.

## 5. Raw shell bypass prevention

### Deliverables

Add a Pi `tool_call` guard for direct shell mutations involving `br update`,
`br close`, `br dep add`, or `br dep remove`. All mutations must use the
guarded broker. Read-only commands such as `br ready --json` remain available.

### Constraints

- Parse quoting, chaining, multiline commands, and substitutions conservatively.
- Block unknown or ambiguous Beads mutations.
- Do not block unrelated shell commands.
- Explain the approved guarded operation when blocking.

### Acceptance criteria

- Direct claim, reassignment, close, and dependency mutations are blocked.
- Quoted, chained, multiline, and substitution-based bypasses are blocked.
- Read-only inspection remains functional.
- Non-Beads commands do not produce false positives.

## Cross-cutting containment: optional vmpi/Gondolin backend

### Purpose

Support running Pi through `@the-agency/vmpi`, which resumes Pi in a Gondolin
QEMU microVM, as an optional containment backend. The backend limits filesystem
visibility and network egress, but does not replace the model-aware Beads
policy. The guard broker and its authorization decisions remain host-side and
must be reached through an explicitly configured, narrowly scoped integration
point.

### Deliverables

- Add a runtime backend contract with at least `direct` and `vmpi` modes; both
  modes invoke the same model identity resolver, ready-list filter, claim
  transaction, shell bypass guard, and audit event schema.
- Document the vmpi/Gondolin assumptions: workspace is mounted read/write at
  `/workspace`, Pi configuration is snapshotted into the guest, sessions are
  synchronized back on exit, network access is allowlisted, and local service
  tunnels are raw TCP exceptions.
- Add a vmpi configuration example that exposes only the guard broker or
  required MCP endpoint, never a broad host network or arbitrary home mount.
- Add checkpoint compatibility metadata containing the Pi version, extension
  package fingerprint, guest package fingerprint, guard version, and relevant
  backend policy. Refuse stale or incompatible checkpoints rather than silently
  reusing them.
- Add bounded VM startup, command, and shutdown timeouts with explicit timeout
  reason codes and cleanup behavior.
- Add an exclusive setup/checkpoint lock and atomic checkpoint replacement so
  concurrent `setup` operations cannot produce a partially trusted checkpoint.
- Define one `GuardBroker` protocol for both direct and vmpi transports. The
  first protocol version exposes only `ready`, `status`, and `claim`; it does
  not expose arbitrary `br` or shell execution.
- Start a per-run loopback broker on an ephemeral port and issue a random
  capability token. If vmpi `localServices` is used, expose only this endpoint
  under a synthetic guest hostname and revoke it when the run ends.
- Provide a transport-only client used by the direct and vmpi adapters so
  authorization and response semantics cannot diverge between backends.
- Require each request to carry a protocol version, request ID, capability
  token, live model metadata, and bounded operation payload. Enforce maximum
  frame size, request timeout, and response correlation.

### Security and reliability constraints

- The vmpi backend must not move authorization into the guest. The host broker
  revalidates the live model and Beads state immediately before every mutation.
- Do not expose the Beads database, Agent Mail, or arbitrary host services to
  the guest unless the service is explicitly configured and its trust boundary
  is documented. A `localServices` raw TCP tunnel bypasses HTTP filtering and
  therefore requires an explicit allowlist, ownership, and audit event.
- Do not mount the host home directory or the live Pi configuration directory.
  Use the snapshot/merge design and restrict extra mounts to validated paths.
- Invoke Pi with an argv-preserving guest API. Do not serialize user arguments
  into a shell command; JSON-quoting alone does not prevent shell expansion of
  metacharacters inside double quotes.
- Treat vmpi `allow-all` setup networking and post-setup hooks as privileged
  provisioning operations. Runtime enforce mode must retain the configured
  deny/custom policy.
- A VM startup hang, checkpoint mismatch, session-merge failure, or broker
  outage must fail closed for mutations and must never be reported as a
  successful claim.
- The guest must not receive the Beads database or an unrestricted MCP/Agent
  Mail service. The broker is the only host-side mutation seam.
- Host resource limits are explicit and observable. The default one-VM budget
  must be documented, and concurrent VM count must be bounded to avoid turning
  containment into a host memory/swap regression.

### Acceptance criteria

- Direct and vmpi-backed Pi sessions produce equivalent authorization decisions
  for the same model and Beads state.
- A guest cannot claim a wrong-model bead by invoking `br` directly, invoking a
  shell through Pi, or reaching an unapproved broker/service endpoint.
- A denied network request, timeout, stale checkpoint, or partial session merge
  emits a bounded structured event with correlation ID and actionable reason.
- Concurrent setup attempts serialize; readers see either the previous valid
  checkpoint or the complete replacement, never a partial file.
- An argv fuzz test proves arguments containing quotes, `$`, backticks,
  semicolons, newlines, and command substitutions arrive unchanged in the
  guest and cannot execute an extra command.
- Resource-limit tests verify that VM count, memory budget, and cleanup are
  enforced under repeated success, timeout, and cancellation paths.
- A wrong capability, expired run, unsupported protocol, mismatched model, or
  malformed frame is rejected without invoking `br`.
- Direct and vmpi adapters use the same broker request/response fixtures and
  produce identical authorization outcomes.

## 6. Non-Pi fallback wrapper

### Deliverables

Provide `pi-beads-guard <command> [args...]` for other harnesses. It must
require and validate `PI_MODEL_ID`, allow read-only operations, enforce exact
assignee matching before mutations, and preserve Beads exit codes.

### Constraints

- Treat `PI_MODEL_ID` as weaker than Pi runtime identity.
- Reject unsupported IDs and arbitrary `--actor` values.
- Never silently bypass the guard when identity is absent.

### Acceptance criteria

- Missing or invalid identity exits nonzero.
- Correct assignments succeed; wrong assignments fail.
- Shell quoting and argument boundaries are preserved.
- Wrapper diagnostics and exit codes remain actionable.

## 7. Concurrency and stale-session handling

### Deliverables

Handle shared-model sessions, model switches, reassignment while a session is
open, and a bead becoming blocked after listing.

### Constraints

- A ready list is advisory, never a claim authorization token.
- Every mutation re-reads Beads state.
- Local caches cannot be authoritative.

### Acceptance criteria

- Stale listings cannot cause cross-model claims.
- Concurrent claims resolve deterministically.
- Model switches cannot reuse previous authorization.
- Reassignment and newly introduced blockers are detected before mutation.

## 8. Audit and observability

### Deliverables

Emit bounded structured events containing `timestamp`, `session_id`, `model_id`,
`bead_id`, `operation`, `decision`, `reason_code`, and `br_exit_code`.

Use reason codes including `MODEL_NOT_SUPPORTED`, `ASSIGNEE_MISMATCH`,
`BEAD_BLOCKED`, `BEAD_NOT_OPEN`, `CLAIM_CONFLICT`, `BEADS_UNAVAILABLE`, and
`POSTCONDITION_FAILED`.

### Constraints

- Never log prompts, source contents, secrets, descriptions, or private paths
  by default.
- Use bounded fields and redacted identifiers.
- Retries must not create unbounded duplicate logs.

### Acceptance criteria

- Every allow, deny, conflict, timeout, and infrastructure failure emits an
  event.
- Authorization failures are distinguishable from Beads outages.
- Event fixtures contain no sensitive content.
- Retry and timeout events remain bounded and correlated.

## 9. Test plan

### Unit tests

Cover identity normalization, exact matching, unknown models, blocked/closed
beads, malformed JSON, command parsing, model switching, stale authorization,
reason codes, timeout handling, and retry exhaustion.

### Integration tests

Use a real temporary Beads database and real `br` subprocesses to verify ready
filtering, successful claims, wrong-model rejection, postcondition checks,
reassignment, and concurrent claim conflicts.

Add a vmpi/Gondolin integration lane (skippable only when QEMU/KVM is
unavailable, with an explicit infrastructure result) that verifies:

- the workspace and Pi snapshot mounts are visible only at their intended guest
  paths;
- allowed provider traffic succeeds while unapproved traffic and unapproved
  local services are denied;
- a deliberately attempted raw `br` mutation reaches the guard and is denied;
- model switching inside a long-lived session forces a fresh host-side
  authorization decision;
- session files survive VM shutdown and merge deterministically after normal
  exit, cancellation, guest failure, and host-side merge failure;
- stale or incompatible checkpoints are rejected and a concurrent setup race
  leaves one valid checkpoint;
- VM startup, broker calls, and shutdown honor bounded timeouts.

### End-to-end tests

Run Pi with the extension and verify: GLM work is visible to `glm-5.2`; a
DeepSeek bead is rejected; switching to `deepseek-v4-flash` changes the list;
raw shell mutation bypass is blocked; and the same policy works through RPC.

Run the same critical workflow once through the direct backend and once through
vmpi. Emit structured step logs containing a correlation ID, backend, model ID,
Beads operation, guest/host phase, timeout budget, and redacted result. Retain
the guest log, broker audit events, checkpoint metadata, and session-merge
manifest on failure without retaining prompts or secrets.

### Constraints

- Prefer real `br` behavior over shallow mocks.
- Use deterministic fixtures and cleanup.
- Retain redacted failure artifacts.
- Exit codes distinguish authorization, dependency, timeout, and
  infrastructure failures.

### Acceptance criteria

- Normal, boundary, failure, race, timeout, retry, and recovery paths pass.
- Failures include command, model ID, bead ID, and reason code.
- Interactive and RPC runs enforce identical policy.
- A deliberately reverted guard causes its corresponding test to fail.
- The direct-vs-vmpi comparison has identical allow/deny outcomes for all
  authorization cases; backend-specific differences are limited to containment
  and lifecycle diagnostics.
- Every skipped VM test names the missing prerequisite and is classified as
  infrastructure, never as a passing functional result.

## 10. Rollout and rollback

### Deliverables

Roll out through:

```text
PI_BEADS_GUARD_MODE=observe|warn|enforce
```

Document emergency override, audit behavior, recovery, and extension/wrapper
version compatibility.

Document vmpi rollout separately: QEMU/KVM prerequisites, memory and concurrent
VM ceilings, checkpoint invalidation/rebuild, raw-TCP local-service review,
session recovery, and fallback to the direct backend.

### Constraints

- Model-driven sessions default to `enforce`.
- Emergency overrides are explicit and audited.
- Never silently downgrade from `enforce`.
- Rollback must not modify or invalidate Beads data.
- Backend fallback must be explicit and audited; a vmpi failure must not
  silently downgrade an enforce-mode session to unrestricted direct execution.

### Acceptance criteria

- Observe mode records decisions without mutation.
- Warn mode records violations while permitting operations.
- Enforce mode blocks mismatches.
- Rollback leaves Beads state valid and versions identifiable.
- Documentation covers override, audit, and recovery procedures.
- A vmpi checkpoint can be invalidated and rebuilt without changing Beads state,
  and fallback/rollback exercises produce the expected audit events.

## Final success criteria

- Pi sessions see only work assigned to their actual model.
- A model cannot claim another model's bead.
- Model switching updates authorization immediately.
- Raw shell access cannot bypass the policy.
- Concurrent sessions remain safe.
- All mutations are verified and auditable.
- Identity, dependency, parsing, timeout, and infrastructure uncertainty fail
  closed.
