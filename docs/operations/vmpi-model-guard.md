# VMPI model guard operations

## Prerequisites

The live VMPI lane uses the Gondolin programmatic backend and requires all of
the following:

- readable and writable `/dev/kvm`;
- QEMU `qemu-system-x86_64` on `PATH`;
- working `qemu-img` storage operations, including sufficient locked memory
  for its io_uring initialization;
- pinned Pi/extension runtime artifacts and compatible Gondolin guest assets;
- a writable VMPI state directory with enough disk space for one checkpoint;
- enough memory for the configured VM budget and one concurrent VM by default.

The `vmpi` CLI executable is not itself a runtime prerequisite. The vMPI
package is reference material for guest orchestration; the supported embedding
seam is Gondolin.

Run the prerequisite check with explicit state and checkpoint paths:

```bash
VMPI_STATE_DIR=/var/lib/sverklo-vmpi \
VMPI_CHECKPOINT_PATH=/var/lib/sverklo-vmpi/base.qcow2 \
npm run guard:vmpi-smoke
```

Exit code `3` means infrastructure unavailable, not a functional pass. The
command emits one structured event for every prerequisite and a summary
containing all missing reason codes. It refuses TCG fallback when KVM is
unavailable. The `vmpi` CLI is not invoked; Gondolin package availability is
checked directly.

After the smoke check is green, Gate C requires these additional inputs:

```bash
VMPI_CHECKPOINT_PATH=/var/lib/sverklo-vmpi/base.qcow2 \
VMPI_ARTIFACT_STORE=/var/lib/sverklo-vmpi/artifacts \
VMPI_ARTIFACT_MANIFEST=/var/lib/sverklo-vmpi/runtime-manifest.json \
VMPI_ARTIFACT_SOURCE=/var/lib/sverklo-vmpi/runtime-source \
VMPI_DB_PATH=/srv/project/.beads/beads.db \
VMPI_WORKSPACE=/srv/project \
VMPI_EXTENSION_DIR=/var/lib/sverklo-vmpi/extensions \
VMPI_MODEL=glm-5.2 \
npm run guard:vmpi-gate
```

`guard:vmpi-gate` resumes the validated checkpoint, starts the host broker,
installs and verifies the pinned runtime, exercises `ready`, runs Pi with
direct argv, and performs graceful cleanup. Set `VMPI_GATE_MODE=parity` to add
the wrong-model denial probe. Exit code `3` is an infrastructure/configuration
classification; exit code `1` is a functional gate failure.

## Resource defaults

The first live tracer uses one VM at a time. The VM memory and CPU values must
be configured explicitly by the backend, recorded in the run event, and checked
by admission control before startup. A run that would exceed the configured
concurrency or memory ceiling is rejected with `RESOURCE_LIMIT_EXCEEDED`.

Every run has one parent deadline. Startup, broker requests, guest execution,
session merge, graceful shutdown, and forced cleanup receive child budgets that
cannot extend it.

## Event and artifact policy

Events use the versioned schema defined by the VMPI plan. The lifecycle
implementation records `event_name`, `event_version`, `sequence`, `timestamp`,
`correlation_id`, `run_id`, `backend`, `phase`, `outcome`, and `duration_ms`,
with `reason_code` on failures. Model identity remains in the broker request
and generated guest configuration; it is not copied into every current
lifecycle event.

Retain only bounded, redacted failure artifacts:

- final run result;
- guest and broker lifecycle events;
- checkpoint manifest and compatibility metadata;
- session merge manifest;
- cleanup/resource diagnostics.

Never retain prompts, capability tokens, secret values, raw guest filesystem
contents, or unredacted guest output.

## Current implementation boundary

The host-side broker, authenticated transport, claim reconciliation, model
identity checks, run controller, `GuestRun` contract, generated guest
configuration, workspace staging, checkpoint trailer validation, resource
admission, quotas, runtime-artifact installation, session merge store, and
fake/streaming tests are implemented. A live checkpoint-backed result remains
environment evidence and must come from `guard:vmpi-gate`; on hosts without
KVM, the smoke result is an explicit infrastructure-unavailable result rather
than evidence of a successful VM run.

## Alerts and recovery

- Missing `run_finalized` after the parent deadline: classify as incomplete run
  and inspect the run ID's cleanup diagnostics.
- Any leaked VM, broker listener, or lease: high-severity resource leak; stop
  new VM admission until the leak is reclaimed.
- Three startup or broker timeouts in five runs: degraded-backend alert; use
  the direct backend only through a new explicit invocation.
- Stale or incompatible checkpoint: checkpoint-maintenance alert; rebuild the
  checkpoint generation without changing Beads state.
- Session merge conflict or failure: recovery-required alert; do not rerun a
  claim. Inspect the staged manifest and reconcile the host session lock.
- Resource admission rejection above the configured ceiling: capacity alert;
  reduce concurrency or increase the explicitly approved host budget.

## Rollback

Rollback stops new VMPI runs, preserves the last valid checkpoint generation,
and leaves Beads records unchanged. A VMPI failure never silently starts an
unrestricted direct run. If direct fallback is approved, it is a new explicit
run with a new correlation ID, new broker lease, and no automatic replay of
claims or guest session state.

Checkpoint rollback selects the previous generation through `CURRENT`; it does
not delete the generation until the replacement has been validated. Session
recovery uses the merge manifest and source hashes to avoid duplicate appends.
