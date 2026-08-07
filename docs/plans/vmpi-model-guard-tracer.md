# VMPI model-guard tracer plan

This plan turns the VMPI handoff into an implementation sequence. It is a
focused containment and authorization plan for `/home/gulp/src/sverklo`; it
does not include unrelated graph, HTTP, authentication, deployment, or
upstream-repository work.

## 1. Mission and scope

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
3. Pass only the endpoint hostname, port, token, protocol version, and run
   expiry to the guest adapter through generated configuration.
4. Revalidate the live model and Beads state immediately before every
   mutation, using the existing `ready`, `status`, and `claim` protocol.
5. Close the broker and revoke the run capability on normal exit, cancellation,
   timeout, guest failure, and host merge failure.

### Deliverables

- A `VmpiRun` or equivalent lifecycle module.
- Explicit run state transitions: `created`, `broker_ready`, `vm_started`,
  `guest_ready`, `closing`, `closed`, and `failed`.
- Structured lifecycle events containing correlation ID, run ID, backend,
  model ID, operation, phase, timeout budget, and redacted reason code.
- Tests proving a token from a closed run cannot authorize a later request.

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
5. Write a replacement checkpoint and metadata to temporary names, validate
   them, then atomically replace the prior complete pair.
6. Ensure readers see either the previous valid checkpoint or the complete new
   checkpoint, never a partial file or mismatched metadata pair.

### Deliverables

- Versioned checkpoint metadata type and validator.
- Lock acquisition, timeout, stale-lock diagnosis, and cleanup behavior.
- Atomic checkpoint replacement helper.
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
- Rebuilding or invalidating a checkpoint does not change Beads records.

## 6. Timeouts, cancellation, sessions, and resource limits

### Steps

1. Define separate bounded budgets for VM startup, broker request, guest
   command, session merge, and shutdown.
2. Attach cancellation handlers before starting VM streams or child waits.
3. On timeout or cancellation, stop guest work, close the VM, close the broker,
   and clean temporary files within a bounded cleanup budget.
4. Prepare the host session snapshot before launch.
5. Merge session files back after normal exit, cancellation, guest failure, and
   host-side merge failure using deterministic conflict rules.
6. Enforce one-VM memory/CPU limits and a maximum concurrent VM count.
7. Record resource usage, cleanup result, and timeout reason without prompts or
   secrets.

### Deliverables

- Timeout and cancellation policy with named reason codes.
- Session merge manifest and conflict behavior.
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
- Repeated runs do not leak VMs, sockets, temporary snapshots, or leases.
- Session outcomes are deterministic for normal exit, cancellation, guest
  failure, and host merge failure.
- Resource tests reject excess concurrent VMs and report actionable diagnostics.

## 7. Safe argv execution and security verification

### Steps

1. Replace any VMPI path that constructs `pi` invocation arguments inside
   `/bin/sh -c` with an argv-preserving guest execution path.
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
3. Add a Gondolin integration lane that is skipped only when QEMU/KVM is
   unavailable and emits an explicit infrastructure result.
4. Add direct-vMPI parity tests using the same broker fixtures and expected
   authorization outcomes.
5. Add E2E scripts for GLM visibility, DeepSeek rejection, model switching,
   shell bypass blocking, RPC transport, session persistence, and cleanup.
6. Emit structured step logs for every integration/E2E stage.
7. Retain redacted guest logs, broker audit events, checkpoint metadata, and
   session manifests only on failure.

### Deliverables

- Focused unit, integration, VMPI, and E2E test files.
- Deterministic setup/teardown helpers.
- Step-level JSON logs with correlation ID, backend, model ID, Beads operation,
  guest/host phase, timeout budget, and redacted result.
- Metrics or counters for startup latency, broker failures, timeout counts,
  denied operations, stale checkpoints, merge failures, resource rejections,
  and cleanup failures.
- Health/readiness checks and a runbook for infrastructure-unavailable,
  broker-outage, checkpoint-invalid, and cleanup-failure states.

### Constraints

- Prefer real collaborators and temporary databases over shallow mocks.
- Functional skips must name the missing prerequisite and use infrastructure
  classification.
- Do not retain prompts, tokens, secrets, or unredacted guest output.
- Test logs must make a failure reproducible without depending on timing luck.

### Acceptance criteria

- Normal, boundary, malformed-input, failure, race, timeout, retry, and
  recovery paths are covered.
- Direct and VMPI authorization outcomes match for every shared case.
- Failures include command, model ID, bead ID when applicable, correlation ID,
  and reason code.
- Monitoring detects missing broker events, stale checkpoints, retry
  exhaustion, session-merge failure, and resource-limit rejection.
- Alert or health-check tests prove both failure and recovery behavior.

## 9. Rollout, rollback, and next implementation slice

### Steps

1. Keep the backend behind an explicit mode such as
   `PI_BEADS_GUARD_MODE=observe|warn|enforce` plus an explicit backend choice.
2. Default model-driven sessions to `enforce` and require explicit audited
   overrides.
3. Document QEMU/KVM prerequisites, memory/concurrency ceilings, checkpoint
   rebuild, raw-TCP local-service review, session recovery, and explicit direct
   fallback.
4. Ensure a VMPI failure never silently downgrades an enforce-mode session to
   unrestricted direct execution.
5. Start implementation with the smallest tracer: one ephemeral broker, one
   generated extension/config, one `ready` request, and complete cleanup.
6. Expand to claim, parity, session, checkpoint, resource, and full E2E lanes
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
- Rollback may not modify or invalidate Beads data.
- No maintainer issue, discussion, PR, or upstream push is part of this plan.
- Performance measurements are fixture-level smoke measurements, not
  cross-machine benchmarks.

### Acceptance criteria

- Observe records decisions without mutation; warn records violations while
  permitting operations; enforce blocks mismatches.
- Explicit fallback and rollback produce expected audit events.
- Checkpoint invalidation/rebuild leaves Beads state unchanged.
- The tracer proves endpoint generation, authorization parity, cleanup, and
  capability expiry, or reports a named infrastructure block.
- The final report lists every changed file, test/check result, scope boundary,
  and unresolved risk without claiming unrun checks passed.
