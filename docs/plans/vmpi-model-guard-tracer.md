# VMPI model-guard tracer plan

This plan turns the VMPI handoff into an implementation sequence. It is a
focused containment and authorization plan for `/home/gulp/src/sverklo`; it
does not include unrelated graph, HTTP, authentication, deployment, or
upstream-repository work.

## 1. Mission and scope

### Required architecture

Define these interfaces before implementing the tracer:

- `RunController`: owns the run ID, correlation ID, parent deadline,
  cancellation, terminalization, and cleanup ordering.
- `Backend`: starts and stops one execution environment and exposes a bounded,
  argv-preserving guest command operation.
- `GuardTransport`: sends only the versioned `ready`, `status`, and `claim`
  requests to the host broker.
- `SessionStore`: snapshots, stages, validates, and commits session changes.
- `CheckpointStore`: validates and atomically publishes checkpoint generations.
- `Policy`: resolves backend mode, model identity, resource limits, and explicit
  fallback behavior.

`RunController` is the only component allowed to coordinate these interfaces.
The VMPI backend must not make Beads decisions, select fallback behavior, or
commit session state independently.

The required run state machine is:

`created -> broker_ready -> environment_ready -> guest_started -> active -> stopping -> committed | failed`

`committed` and `failed` are terminal. Every transition is recorded once.
Cleanup is idempotent and may run after either terminal state without changing
the terminal result.

### Steps

1. Implement a VMPI backend that runs the existing Pi model guard inside a
   Gondolin VM while keeping Beads authorization on the host.
2. Prove one end-to-end `ready` request for a model-assigned leaf before adding
   claim or broad interactive behavior.
3. Preserve one authorization contract for direct and VMPI execution.
4. Treat missing VM prerequisites as an explicit infrastructure result, never
   as functional success.

### Deliverables

- A documented `direct`/`vmpi` backend boundary.
- A host-owned VMPI run lifecycle wrapper.
- A fake backend and fake clock implementing the same lifecycle interfaces for
  deterministic failure testing.
- A first tracer test for one `ready` request, cleanup, and capability expiry.
- A reproducible record of infrastructure prerequisites and classifications.

### Constraints

- Authorization remains in the host `GuardBroker`.
- The guest must not receive the Beads database, Agent Mail, unrestricted MCP,
  the host home directory, or live Pi configuration.
- Do not modify unrelated dirty files: `.mcp.json`, `.beads/`, or
  `CLAUDE.md.bak`.
- Do not push, open an upstream issue, open a discussion, or submit a PR.

### Acceptance criteria

- A direct and VMPI request for the same model and Beads state produce the same
  authorization decision in shared fixtures.
- The tracer never reports a successful claim when VMPI startup, broker access,
  or cleanup fails.
- Every unavailable prerequisite is reported with an infrastructure reason
  code and a non-success exit classification.
- No component other than the host policy/broker can authorize or mutate a
  Beads record.
- Illegal state transitions and duplicate terminalization are rejected and
  produce one diagnostic event.

## 2. Current environment and assumptions

### Steps

1. Record the repository branch and worktree state before implementation.
2. Verify `/dev/kvm`, QEMU, the `vmpi` command, Node, and installed package
   versions as separate prerequisites.
3. Inspect the VMPI and Gondolin declarations used by the implementation,
   rather than assuming CLI behavior.
4. Keep temporary tracer assets outside the repository unless a test fixture
   requires a committed file.

### Deliverables

- A prerequisite checker used by the VMPI integration lane.
- A short operator document listing required QEMU/KVM access, VM memory, CPU,
  and concurrency limits.
- A recorded distinction between “functional failure” and “infrastructure
  unavailable”.

### Constraints

- The current host has no `/dev/kvm`, does have `/usr/bin/qemu-system-x86_64`,
  and does not have `vmpi` on `PATH`; do not claim a live VM result here.
- Do not silently fall back to slow TCG/emulation.
- Do not treat an existing checkpoint as valid merely because its file exists.

### Acceptance criteria

- The prerequisite checker identifies each missing item independently.
- The VMPI lane is skippable only for a named infrastructure condition; skipped
  tests cannot be counted as functional passes.
- The operator document states the default VM memory budget, maximum concurrent
  VMs, startup/command/shutdown timeouts, and cleanup expectations.

## 3. Host broker and transport lifecycle

### Steps

1. Start `BrokerServer` on loopback with an ephemeral port for every VMPI run.
2. Generate a cryptographically random capability token per run.
3. Create a capability lease containing a run ID, issued-at time, monotonic
   expiry deadline, protocol version, and token fingerprint. Validate the lease
   on every request.
4. Pass only the endpoint hostname, port, lease ID, token, protocol version,
   and expiry to the guest adapter through generated configuration.
5. Revalidate the live model and Beads state immediately before every
   mutation, using the existing `ready`, `status`, and `claim` protocol.
6. Close the broker and revoke the run capability on normal exit, cancellation,
   timeout, guest failure, and host merge failure.
7. Define retry policy: `ready` and `status` may retry within the remaining
   lease deadline; `claim` is not automatically retried after an ambiguous
   timeout and must reconcile with `status` before any further mutation.

The protocol request must carry `version`, `runId`, `requestId`, capability
lease data, live model metadata, operation, and bounded operation payload. The
server must bind the request to the active run and reject a request ID reused
with a different normalized payload. If request-result caching is not used,
`claim` remains non-retryable after an ambiguous response and reconciliation
must use `status`.

### Deliverables

- A `VmpiRun` or equivalent lifecycle module.
- Explicit run state transitions matching the controller state machine:
  `created`, `broker_ready`, `environment_ready`, `guest_started`, `active`,
  `stopping`, `committed`, and `failed`.
- Structured lifecycle events containing correlation ID, run ID, backend,
  model ID, operation, phase, timeout budget, and redacted reason code.
- A versioned event schema with `event_name`, `event_version`, monotonic
  sequence number, timestamp, correlation ID, run ID, backend, model ID,
  phase, outcome, reason code, and duration. Events are written to a bounded
  JSONL artifact and summarized in a final result record.
- Tests proving a token from a closed run cannot authorize a later request.
- Protocol tests for expiry, duplicate request IDs, request-ID/payload
  conflicts, broker restart, lost responses, and claim reconciliation.

### Constraints

- The broker is the only host mutation seam.
- The guest receives no arbitrary `br` or shell execution operation.
- Capability tokens and secret values must never appear in logs or retained
  failure artifacts.
- Broker shutdown must be awaited; dropping a socket reference is insufficient.

### Acceptance criteria

- Two concurrent runs receive different ports or endpoint instances and tokens.
- Wrong capability, expired run, unsupported protocol, malformed frame, and
  mismatched model requests are rejected without invoking `br`.
- Every terminal path closes the broker and records exactly one terminal event.
- A broker outage cannot be reported as a successful claim.
- A claim that may have reached `br` is never repeated solely because its
  response was lost.
- Expired or revoked leases cannot invoke `br`.

## 4. Guest configuration, mounts, and Pi adapter

### Steps

1. Generate a temporary Pi configuration snapshot from the host Pi config.
2. Generate a per-run extension/config artifact containing only the broker
   connection metadata required by the model guard.
3. Mount the workspace read/write at `/workspace`.
4. Mount the Pi snapshot at `/root/.pi`, never the live host Pi directory.
5. Expose only the broker through a synthetic guest hostname and raw TCP
   `localServices` mapping when that transport is required.
6. Do not expose arbitrary host mounts, Agent Mail, the Beads database, or broad
   network access.
7. Remove temporary endpoint/config material during all cleanup paths.

### Deliverables

- A generated extension/config builder with validation for guest paths,
  endpoint fields, expiry, and model metadata.
- A minimal VMPI configuration example with deny-all or explicitly allowlisted
  networking and one broker service.
- Mount validation and cleanup helpers.
- Tests proving intended guest paths are visible and unintended host paths are
  not exposed.

### Constraints

- `localServices` is a raw TCP exception that bypasses HTTP filtering; its host,
  port, owner, and audit behavior must be explicit.
- Never use fixed production ports or hardcoded capability tokens.
- Never serialize endpoint or Pi arguments into an untrusted shell string.
- Guest extension failures must fail closed for mutation operations.

### Acceptance criteria

- The guest can reach the broker only at its generated synthetic endpoint.
- A raw `br` mutation attempted in the guest is denied or unavailable and does
  not change Beads state.
- The host workspace and Pi snapshot are visible only at their intended paths.
- Temporary configuration and endpoint material are removed after success,
  cancellation, timeout, guest failure, and merge failure.

## 5. Checkpoint compatibility and concurrency

### Steps

1. Define a versioned guard checkpoint metadata schema containing at least Pi
   version, extension fingerprint, guest package fingerprint, guard version,
   backend policy, Gondolin asset identity, and creation time.
2. Validate both the Gondolin checkpoint metadata and guard metadata before
   resume.
3. Reject stale, incomplete, unsupported, or policy-incompatible checkpoints
   with actionable reason codes.
4. Add an exclusive setup/checkpoint lock.
5. Write each replacement into a new immutable generation directory containing
   the qcow2 file and metadata.
6. Validate the complete generation, flush required files, then atomically
   replace one `CURRENT` manifest that names the generation and its hashes.
7. Ensure readers resolve only the generation named by `CURRENT`; never infer
   validity from an unreferenced file.

### Deliverables

- Versioned checkpoint metadata type and validator.
- Lock acquisition, timeout, stale-lock diagnosis, and cleanup behavior.
- Atomic checkpoint replacement helper.
- Generation manifest format, hash validation, durable publication, and safe
  garbage collection of unreferenced generations.
- Migration/rebuild documentation for old metadata, including the current
  timestamp-only sidecar.

### Constraints

- A checkpoint file existing on disk is not sufficient evidence of trust.
- A failed migration or validation must not alter Beads state.
- Never delete the last known-good checkpoint before the replacement is
  durable and validated.
- Concurrent setup must be bounded and deterministic.

### Acceptance criteria

- Missing or mismatched metadata prevents resume and identifies the mismatch.
- Concurrent setup attempts serialize.
- A killed or failed setup leaves the previous valid checkpoint usable.
- No reader observes a partial qcow2 file or metadata pair.
- A crash before `CURRENT` replacement leaves the old generation usable.
- A crash after `CURRENT` replacement leaves the newly named generation
  complete and hash-valid.
- Rebuilding or invalidating a checkpoint does not change Beads records.

## 6. Timeouts, cancellation, sessions, and resource limits

### Steps

1. Define one monotonic parent run deadline and child budgets for VM startup,
   broker request, guest command, session merge, graceful shutdown, and forced
   cleanup. No child budget may extend the parent deadline.
2. Attach cancellation handlers before starting VM streams or child waits.
3. On timeout or cancellation, stop accepting new broker requests, cancel guest
   work, request graceful VM shutdown, wait for the shutdown budget, force-close
   the VM/process group if needed, close the broker, and clean temporary files
   within the remaining cleanup budget.
4. Prepare the host session snapshot before launch.
5. Produce a merge manifest containing host pre-run hashes/sizes, guest hashes/
   sizes, operation type, and a merge generation ID.
6. Stage and validate every merged file before publishing any host change.
7. Acquire a host session lock, verify host pre-run hashes are unchanged, and
   atomically publish the staged files. A concurrent host edit fails closed and
   preserves the staged recovery artifact.
8. Make retries idempotent by recording the merge generation and source hashes;
   never append the same guest bytes twice.
9. Enforce one-VM memory/CPU limits and a maximum concurrent VM count.
10. Record resource usage, cleanup result, and timeout reason without prompts or
   secrets.

### Deliverables

- Timeout and cancellation policy with named reason codes.
- Cleanup escalation policy distinguishing graceful shutdown, forced shutdown,
  and leaked-resource detection.
- Session merge manifest and conflict behavior.
- Staged merge transaction, host session lock, conflict artifact, and
  idempotent recovery command.
- Resource admission/lease guard and cleanup diagnostics.
- Tests for repeated success, timeout, cancellation, guest failure, partial
  merge, and broker outage.

### Constraints

- A timeout must not be retried blindly if the operation may have mutated Beads.
- Cleanup errors must not be silently discarded; they must be surfaced in the
  terminal event while preserving the primary failure.
- The default budget must protect the host from VM/swap regressions.
- Session merge must not expose prompts or secret values in artifacts.

### Acceptance criteria

- Startup, broker calls, commands, merge, and shutdown each honor their own
  deadline.
- Every timeout and cancellation path closes all owned resources.
- A stuck guest or QEMU process is force-terminated within the parent deadline,
  and the result identifies whether graceful or forced cleanup was used.
- No retry starts after the parent deadline or after a mutation has become
  ambiguous.
- Repeated runs do not leak VMs, sockets, temporary snapshots, or leases.
- Session outcomes are deterministic for normal exit, cancellation, guest
  failure, and host merge failure.
- Resource tests reject excess concurrent VMs and report actionable diagnostics.

## 7. Safe argv execution and security verification

### Steps

1. Replace any VMPI path that constructs `pi` invocation arguments inside
   `/bin/sh -c` with an argv-preserving guest execution path. The implementation
   must use a direct guest argv/PTY API or a fixed guest launcher that receives
   a length-delimited argv payload; JSON quoting inside a shell is prohibited.
2. Define the exact guest command and environment contract.
3. Test arguments containing quotes, `$`, backticks, semicolons, newlines,
   command substitutions, glob characters, and spaces.
4. Attempt direct `br` mutation, shell mutation, unapproved network access, and
   unapproved local-service access from the guest.
5. Verify that blocked operations produce structured diagnostics and no Beads
   mutation.

### Deliverables

- Safe guest argv launcher.
- Security regression tests for shell injection and path/mount escape attempts.
- Network and local-service allowlist tests.
- Redacted security-failure artifacts with correlation IDs.

### Constraints

- JSON quoting is not an acceptable substitute for argv preservation.
- Do not broaden network policy to make a test pass.
- Do not place secrets in command lines, guest persistent storage, or logs.
- Authorization decisions must be made by the host broker, not by guest code.

### Acceptance criteria

- Every fuzz argument reaches the guest unchanged and cannot execute an extra
  command.
- Wrong-model claims remain blocked through direct `br`, Pi shell, and broker
  paths.
- Unapproved network and local-service requests are denied.
- A deliberately reverted launcher or guard causes its regression test to fail.

## 8. Testing and observability

### Steps

1. Add unit tests for identity normalization, protocol validation, lifecycle
   state transitions, endpoint generation, metadata validation, lock behavior,
   timeout classification, session merge, and cleanup.
2. Add integration tests with a real temporary Beads database and real `br`
   subprocesses for ready filtering, claim success, wrong-model rejection,
   reassignment, postcondition failure, and concurrent conflicts.
3. Add an always-runnable fake-backend lane with deterministic fault injection
   for startup hang, broker outage, lost response, checkpoint mismatch,
   cancellation, partial merge, cleanup failure, and resource exhaustion.
4. Add a Gondolin integration lane that is skipped only for an explicitly
   diagnosed infrastructure prerequisite such as missing QEMU/KVM, missing
   compatible guest assets, unwritable state storage, or insufficient resource
   budget. Emit an explicit infrastructure result for every skip.
5. Run the shared authorization/lifecycle contract suite against both fake and
   live adapters where the prerequisite exists.
6. Add direct-vMPI parity tests using the same broker fixtures and expected
   authorization outcomes.
7. Add E2E scripts for GLM visibility, DeepSeek rejection, model switching,
   shell bypass blocking, RPC transport, session persistence, and cleanup.
8. Emit structured step logs for every integration/E2E stage.
9. Retain redacted guest logs, broker audit events, checkpoint metadata, and
   session manifests only on failure.

### Deliverables

- Focused unit, integration, VMPI, and E2E test files.
- A fault-injectable fake backend and a shared adapter contract suite.
- Deterministic setup/teardown helpers.
- Step-level JSON logs with correlation ID, backend, model ID, Beads operation,
  guest/host phase, timeout budget, and redacted result.
- Metrics or counters for startup latency, broker failures, timeout counts,
  denied operations, stale checkpoints, merge failures, resource rejections,
  and cleanup failures.
- Define these operational signals and thresholds:
  - `run_finalized` absent after the parent deadline: incomplete-run alert;
  - any leaked VM, broker listener, or lease after cleanup: high-severity
    resource-leak alert;
  - three startup or broker timeouts in five runs: degraded-backend alert;
  - any stale/incompatible checkpoint use attempt: checkpoint-maintenance alert;
  - any session merge conflict or failure: recovery-required alert;
  - resource admission rejection above the configured ceiling: capacity alert.
- Health/readiness checks and a runbook for infrastructure-unavailable,
  broker-outage, checkpoint-invalid, and cleanup-failure states.

### Constraints

- Prefer real collaborators and temporary databases over shallow mocks.
- Functional skips must name the missing prerequisite and use infrastructure
  classification.
- Do not retain prompts, tokens, secrets, or unredacted guest output.
- Test logs must make a failure reproducible without depending on timing luck.
- Logs use stable event names and bounded fields; prompts, tokens, secrets,
  filesystem contents, and raw guest output are never emitted.

### Acceptance criteria

- Normal, boundary, malformed-input, failure, race, timeout, retry, and
  recovery paths are covered.
- Direct and VMPI authorization outcomes match for every shared case.
- Failures include command, model ID, bead ID when applicable, correlation ID,
  and reason code.
- Monitoring detects missing broker events, stale checkpoints, retry
  exhaustion, session-merge failure, and resource-limit rejection.
- Alert or health-check tests prove both failure and recovery behavior.
- Tests verify event ordering, missing-terminal-event detection, alert firing,
  alert recovery, redaction, and bounded artifact size.

## 9. Rollout, rollback, and next implementation slice

### Required sequencing

The implementation must proceed through these gates:

1. Gate A: protocol lease semantics, lifecycle interfaces, fake backend, and
   unit tests.
2. Gate B: checkpoint generations, session merge transaction, timeout cleanup,
   and deterministic fault matrix.
3. Gate C: one live VMPI `ready` tracer on a host with all prerequisites.
4. Gate D: direct-vMPI parity, security containment, claim reconciliation,
   resource limits, and full E2E.

Gates A and B must be runnable without KVM. Gates C and D may be classified as
infrastructure-unavailable, but must not be reported as functionally complete
without live evidence.

### Steps

1. Keep the backend behind an explicit mode such as
   `PI_BEADS_GUARD_MODE=observe|warn|enforce` plus an explicit backend choice.
2. Resolve backend choice exactly once before broker or VM startup. Persist the
   chosen backend in the run context and audit event.
3. Default model-driven sessions to `enforce` and require explicit audited
   overrides.
4. Document QEMU/KVM prerequisites, memory/concurrency ceilings, checkpoint
   rebuild, raw-TCP local-service review, session recovery, and explicit direct
   fallback.
5. Ensure a VMPI failure never silently downgrades an enforce-mode session to
   unrestricted direct execution. A direct fallback is a separate explicit
   invocation with a new run ID and no automatic replay of claims or guest
   state.
6. Start implementation with the smallest tracer: one ephemeral broker, one
   generated extension/config, one `ready` request, and complete cleanup.
7. Expand to claim, parity, session, checkpoint, resource, and full E2E lanes
   only after the tracer is green or explicitly infrastructure-skipped.

### Deliverables

- Backend selection and rollout configuration documentation.
- Emergency override and audit procedure.
- Rollback/recovery runbook that preserves Beads state.
- First tracer implementation and focused tests.
- A final verification receipt listing commands, results, skipped VM lanes, and
  remaining risks.

### Constraints

- No silent backend fallback.
- `observe` and `warn` affect authorization reporting only; they do not broaden
  VM mounts or network access.
- Backend failure after startup cannot be recovered by switching transport in
  the same run.
- Rollback may not modify or invalidate Beads data.
- No maintainer issue, discussion, PR, or upstream push is part of this plan.
- Performance measurements are fixture-level smoke measurements, not
  cross-machine benchmarks.

### Acceptance criteria

- Observe records decisions without mutation; warn records violations while
  permitting operations; enforce blocks mismatches.
- Explicit fallback and rollback produce expected audit events.
- A failed VMPI run produces no implicit direct run, no automatic claim retry,
  and no duplicated session merge.
- Checkpoint invalidation/rebuild leaves Beads state unchanged.
- The tracer proves endpoint generation, authorization parity, cleanup, and
  capability expiry, or reports a named infrastructure block.
- The final report lists every changed file, test/check result, scope boundary,
  and unresolved risk without claiming unrun checks passed.
- A fake-backend result proves lifecycle and policy behavior only; it does not
  prove Gondolin isolation or QEMU resource behavior.
- The final report names the highest completed gate and separately reports any
  unavailable live gate.
