# Durable Gondolin VMPI integration plan

This plan turns the current VMPI/Gondolin seam into a verifiable execution
module. It is based on the pinned `@earendil-works/gondolin` `0.12.0` source,
the vMPI `0.4.1` reference flow, the local implementation at commit `a8cbb54`,
and the exported integration analysis in
`docs/research/ChatGPT-VMPI Gondolin Integration Analysis.md`.

The design uses one deep host-owned run module. Callers provide a policy,
artifact identity, checkpoint generation, and guest request; the module owns
mounts, network policy, execution streams, quotas, cancellation, cleanup, and
result classification. The Gondolin adapter remains replaceable behind the
existing `Backend` seam, while streaming and lifecycle semantics become part
of that seam instead of being hidden behind a misleading `Promise` shape.

## 1. Target architecture and invariants

### Steps

1. Define `GuestRun` as the only caller-facing execution interface for a
   VMPI-backed run. It accepts a validated `RunSpec` and exposes:

   ```ts
   interface GuestRun {
     start(): Promise<void>
     execute(request: GuestCommand): Promise<GuestCommandResult>
     stop(mode: 'graceful' | 'force'): Promise<CleanupResult>
   }
   ```

2. Keep `RunController` above `GuestRun`. `RunController` owns run IDs,
   deadlines, state transitions, terminalization, and cleanup ordering.
3. Keep `GondolinBackend` below `GuestRun`. It owns checkpoint resume, VM
   creation, mounts, network hooks, command streams, and VM close. It does not
   authorize Beads operations or decide fallback behavior.
4. Move dynamic per-run endpoint and mount data into an immutable `RunSpec`
   produced after broker startup and before VM startup. Do not mutate backend
   fields after `start()` begins.
5. Record the selected backend, model identity, checkpoint generation,
   artifact identity, resource limits, and network rule in the run context.

### Deliverables

- `RunSpec`, `GuestCommand`, `GuestCommandResult`, and `CleanupResult` types.
- A narrow `GuestRun` interface implemented by the Gondolin adapter and the
  deterministic fake adapter.
- A lifecycle diagram and state/error table in this document's implementation
  notes or adjacent source comments.
- Removal or deprecation of the promise-only `GondolinVm.shell` contract.

### Constraints

- The host broker remains the only Beads mutation seam.
- No caller receives a raw Gondolin `VM`, `ExecProcess`, socket, or VFS
  provider.
- The backend cannot select direct fallback, retry a claim, or merge sessions.
- `RunSpec` is immutable after validation; secrets are redacted from its
  serialized diagnostics.

### Acceptance criteria

- Direct and Gondolin adapters satisfy the same `GuestRun` contract tests.
- Illegal lifecycle transitions and duplicate terminalization produce one
  terminal event and no second cleanup sequence.
- A failed `RunSpec` validation starts neither a broker-backed VM nor a guest.
- The public interface does not expose Gondolin-specific streaming or mount
  implementation details.

## 2. Streaming argv execution and cancellation

### Steps

1. Replace the local `GondolinVm.shell()` promise abstraction with an internal
   adapter over Gondolin `ExecProcess`.
2. Launch Pi with an array command and an absolute executable:

   ```ts
   vm.exec(['/usr/bin/pi', ...argv], {
     cwd: '/workspace',
     stdin: true,
     pty: true,
     stdout: 'pipe',
     stderr: 'pipe',
     signal,
     windowBytes: configuredOutputWindow,
   })
   ```

3. Consume `proc.output()` continuously. Count UTF-8 bytes as chunks arrive,
   stop admitting output at the configured quota, and retain only bounded
   redacted diagnostics.
4. Give every command a child deadline strictly inside the parent run
   deadline. On deadline or caller cancellation, abort the process signal,
   stop reading new work, and escalate to VM close if the process does not
   settle within the shutdown budget.
5. Preserve interactive controls internally (`write`, `end`, `resize`) but
   expose only the minimum command operation required by the model-guard
   tracer.
6. Return an explicit result containing exit code, signal/cancellation reason,
   bounded stdout/stderr summaries, and quota usage. Never infer success from
   a missing result after cancellation.

### Deliverables

- A streaming `ExecProcess` adapter with bounded output accounting.
- Command and VM shutdown child-budget helpers.
- A command result schema with explicit `completed`, `timed_out`,
  `cancelled`, `quota_exceeded`, and `vm_failed` outcomes.
- Tests for large stdout, large stderr, interleaved streams, shell
  metacharacters, cancellation, timeout, and forced VM close.

### Constraints

- Never serialize argv into `/bin/sh -c`, JSON shell quoting, or a temporary
  command string.
- A quota failure must not wait for an unbounded guest stream to finish.
- Gondolin `AbortSignal` is advisory; VM close is the hard containment action.
- Command output and prompts must not enter retained artifacts or telemetry.

### Acceptance criteria

- Every fuzz argument reaches the guest unchanged and cannot execute a second
  command.
- A producer that exceeds stdout/stderr quota is terminated or its VM is
  force-closed within the command cleanup budget.
- A command timeout produces no successful run result and leaves no live VM.
- A cancellation test proves the guest process is no longer running after VM
  teardown, or reports a named leaked-resource failure.
- Output accounting matches bytes observed from the streams, not final result
  fields that may be empty in pipe mode.

## 3. Runtime artifacts and checkpoint generations

### Steps

1. Define a pinned runtime manifest containing Pi version, Node/runtime
   version, extension fingerprint, guard version, target OS/libc/architecture,
   every guest file's size and SHA-256, and the Gondolin guest asset build ID.
2. Make `RuntimeArtifactStore` prepare immutable artifacts before VM startup.
   The Gondolin factory must consume the prepared artifact rather than merely
   validate it.
3. Build a persistent guest runtime layout. Pi and `/usr/bin/pi` must resolve
   to disk-backed paths inside the checkpoint; neither may depend on `/tmp`,
   `/root`, or a host live directory after resume.
4. Create a checkpoint builder that boots a temporary writable VM, installs the
   pinned runtime, writes the guard extension, verifies the guest tools, and
   checkpoints only after the smoke command succeeds.
5. Extend `CheckpointStore` validation to load Gondolin's checkpoint trailer,
   compare its `guestAssetBuildId` with the manifest, and compare the guest
   runtime fingerprint with the checkpoint metadata.
6. Publish the qcow2 plus metadata as one immutable generation, then atomically
   replace `CURRENT`. Never delete the last valid generation before the new
   generation is validated and durable.
7. Reject old timestamp-only sidecars, incomplete artifacts, mismatched
   architecture/libc, wrong guest asset IDs, and missing `/usr/bin/pi` with
   named reason codes.

### Deliverables

- Versioned runtime manifest and validator.
- Checkpoint builder/validator with Gondolin trailer inspection.
- Persistent guest runtime installation layout and smoke command.
- Artifact-to-checkpoint identity comparison.
- Generation migration/rebuild runbook and tests for crash-safe publication.

### Constraints

- No `latest` dependency resolution during a run.
- Host Pi configuration is copied into a snapshot; the live host Pi directory
  is never mounted.
- Artifact and checkpoint paths are immutable for the lifetime of a run.
- A checkpoint file's existence is never treated as validity.

### Acceptance criteria

- A valid generation resumes with matching Gondolin assets and executes
  `/usr/bin/pi` without host setup.
- A mismatched guest asset, runtime hash, target platform, or guard version is
  rejected before Beads access.
- A crash before or during `CURRENT` replacement leaves the previous valid
  generation usable.
- Rebuilding a checkpoint does not modify Beads state.
- The artifact cache remains within its configured total byte limit and does
  not accept symlinked files.

## 4. KVM, filesystem, and network containment

### Steps

1. Add explicit VM policy fields for `vmm`, `accel`, machine type, startup
   timeout, memory, CPU count, and output window.
2. For the production VMPI lane, require:

   ```ts
   sandbox: { vmm: 'qemu', accel: 'kvm', console: 'none' }
   ```

   and separately require readable/writable `/dev/kvm` before startup.
3. Mount only the staged workspace and generated extension/config paths. Keep
   `.beads`, `.git`, credentials, sockets, Agent Mail, and the host Pi
   directory outside the export.
4. Use deny-all HTTP hooks and one exact TCP mapping keyed as
   `synthetic-hostname:broker-port` to `127.0.0.1:broker-port`.
5. Add a negative network probe from the guest for an unrelated host, an
   unrelated port on the synthetic hostname, and an unapproved loopback
   service.
6. Close the VM and remove temporary mounts/configuration on every terminal
   path, including startup failure and forced cleanup.

### Deliverables

- Explicit KVM/QEMU policy and prerequisite checker.
- Mount allowlist validator and protected-path tests.
- Exact broker TCP mapping builder.
- Guest network containment and negative-route integration tests.
- Operator documentation for KVM permissions, state storage, and cleanup.

### Constraints

- No silent TCG fallback in the production lane.
- No broad `127.0.0.1`, host-network, unrestricted HTTP, or arbitrary TCP
  mapping.
- A raw TCP local-service rule is treated as privileged and audited.
- Guest writes go to a staged export, never directly to the host checkout.

### Acceptance criteria

- Missing or unusable KVM yields `KVM_UNAVAILABLE` before VM creation.
- The guest can reach the broker through exactly one configured host/port pair.
- Unapproved HTTP, TCP, filesystem, and host-path probes fail without side
  effects.
- The host checkout, `.beads`, `.git`, Pi credentials, and runtime sockets are
  absent from the guest view.
- Cleanup removes all temporary endpoint and mount material after success,
  failure, timeout, cancellation, and startup error.

## 5. Broker, extension, and authorization parity

### Steps

1. Keep `BrokerServer` as the sole host authorization implementation for
   `ready`, `status`, and `claim`.
2. Generate the extension from the per-run broker lease and model identity,
   but keep the capability token out of logs and persistent checkpoint data.
3. Make the guest extension use the transport-only broker client for its
   model-guard tools; guest model checks are fail-closed diagnostics, never a
   replacement for host authorization.
4. Exercise the same request fixtures through the direct adapter and the
   Gondolin guest path.
5. Treat ambiguous claim timeouts as reconciliation-required. Reconcile with
   `status`; never retry a claim merely because its response was lost.
6. Revoke the lease by closing the broker before any fallback decision. A
   direct fallback is a new explicitly audited run with a new run ID.

### Deliverables

- Shared authorization contract suite.
- Generated extension integration test using a real temporary broker.
- Direct-versus-Gondolin parity fixtures for supported and rejected models.
- Claim ambiguity/reconciliation tests.
- Redacted broker audit events with stable reason codes.

### Constraints

- The guest receives no Beads database, `br` executable, shell mutation
  operation, or unrestricted MCP transport.
- Model identity is revalidated immediately before mutation.
- Capability leases are per-run, expiring, and invalid after broker close.
- No automatic claim replay or backend downgrade.

### Acceptance criteria

- GLM receives only its assigned ready work; DeepSeek receives none when the
  fixture assigns work to GLM.
- Wrong-model, expired-lease, closed-broker, malformed, and duplicate/conflict
  requests cannot invoke `br`.
- Direct and Gondolin outcomes match for `ready`, `status`, allowed `claim`,
  denied `claim`, and ambiguous claim reconciliation.
- Every successful claim has a host-side postcondition proving the expected
  model and state.

## 6. Run lifecycle, session merge, and resource limits

### Steps

1. Use one parent deadline and derive broker, startup, command, merge,
   graceful-shutdown, and forced-cleanup budgets from it.
2. Attach cancellation handlers before VM startup and command execution.
3. Reserve memory/CPU before VM creation and release the reservation exactly
   once during cleanup.
4. Stage guest session changes outside the host checkout, validate hashes and
   protected paths, and publish under an exclusive host session lock.
5. Make multi-file merge publication recoverable: prepare all files first,
   retain originals, roll back touched paths on failure, and persist a
   generation manifest for operator recovery.
6. Bound workspace files/bytes, artifact bytes, event bytes, broker frames,
   retained duplicate requests, stdout/stderr, and concurrent VMs.
7. Emit one final result identifying cleanup mode, resource usage, merge
   generation, timeout/cancellation reason, and any leak.

### Deliverables

- Parent/child deadline utility and cancellation policy.
- Session merge transaction and recovery command/documentation.
- Resource admission and per-run quota wiring.
- Fault matrix covering startup, broker outage, command timeout, cancellation,
  quota exhaustion, merge conflict, and cleanup failure.
- Leak-soak test for 100 sequential fake runs.

### Constraints

- No child deadline may exceed the parent deadline.
- Cleanup errors remain visible without replacing the primary failure.
- A failed or ambiguous mutation is never blindly retried.
- Session merge never publishes partial guest state as success.

### Acceptance criteria

- Every terminal path closes VM, broker, lease, workspace export, and endpoint
  material exactly once or reports a named leak.
- Repeated successful merges are idempotent; concurrent host edits fail closed.
- Queue/resource saturation produces deterministic infrastructure errors and no
  leaked reservation.
- A timed-out command cannot leave a guest process running after VM teardown.

## 7. Verification gates and rollout

### Steps

1. Keep Gate A (protocol, lifecycle, fake adapter) and Gate B (checkpoint,
   merge, timeout, resource fault matrix) runnable without KVM.
2. Add Gate C: one live KVM-backed Gondolin run that resumes a validated
   checkpoint, launches Pi, reaches the broker, and completes one `ready`
   request.
3. Add Gate D: direct-versus-Gondolin parity, negative filesystem/network
   probes, claim reconciliation, cancellation, cleanup, and the 100-run soak.
4. Make the prerequisite command report KVM, QEMU, Gondolin package, state
   directory, checkpoint, guest asset, and writable-storage results separately.
5. Publish a verification receipt listing exact commit, package versions,
   commands, pass/fail results, infrastructure skips, and unresolved risks.
6. Roll out in `observe`, then `warn`, then `enforce`; require explicit audited
   fallback and never downgrade an enforce-mode run implicitly.

### Deliverables

- Live VMPI ready/parity runner and infrastructure skip classification.
- `scripts/model-guard-vmpi-gate.mjs` with explicit Gate C/D environment inputs,
  redacted structured events, and exit-code classification.
- Security containment test report.
- Rollout/rollback runbook with checkpoint rebuild and session recovery.
- Final verification receipt and release checklist.

### Constraints

- A fake adapter result never counts as live Gondolin evidence.
- Missing KVM or checkpoint is an infrastructure result, not a pass.
- No push, PR, or upstream contribution is implied by this plan.
- The live lane must use the direct Gondolin adapter, not the vMPI CLI.

### Acceptance criteria

- Gate C is either live-green with retained redacted evidence or explicitly
  classified with every missing prerequisite and exit code.
- Gate D proves positive authorization, negative containment, argv integrity,
  bounded output, cancellation, cleanup, and parity.
- The final report names the highest completed gate and does not claim skipped
  gates passed.
- The operator can roll back without deleting Beads data or the last valid
  checkpoint generation.

## Current baseline and bet-invalidating condition

The current implementation has the broker, lifecycle, caller-facing
`GuestRun` contract, fake adapter, streamed Gondolin execution seam, artifact
store, Gondolin-trailer checkpoint validation, workspace policy, quotas,
per-run exact network configuration, mount allowlisting, and a pinned QEMU/KVM
factory seam. The prepared artifact is identity-bound to the checkpoint and
passed into the factory, while persistent guest installation and live
checkpoint-backed execution still require Gate C evidence.

The integration is durable only after Gate C proves a real checkpoint-backed
`ready` run and Gate D proves parity, negative containment, bounded streaming
output, cancellation, and cleanup on the target host.
