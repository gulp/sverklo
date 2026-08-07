---
author: agent
model: gpt-5
type: handoff
vx_review: unreviewed
created: 2026-08-07
updated: 2026-08-07
repos:
  - /home/gulp/shower-thoughts/frog
  - /home/gulp/src/sverklo
---
# HANDOFF SUMMARY

## 1) Mission State

- Current objective: carry forward the VMPI/Gondolin model-aware Beads guard work in `/home/gulp/src/sverklo`.
- Current status: host-side broker, authenticated transport, Pi adapter, shell guard, and a prerequisite smoke script exist; the actual direct-vMPI parity path is not implemented.
- Definition of done: direct and vMPI sessions must share authorization semantics, expose only a narrow host broker seam, enforce bounded lifecycle and checkpoint/session safety, and pass focused integration/E2E coverage.
- Immediate next best action: implement one `VmpiRun` lifecycle tracer that starts an ephemeral host broker, generates per-run guest configuration and capability material, executes one `ready` request, and cleans up deterministically.

## 2) Stable Context (carry forward)

- Repository: `/home/gulp/src/sverklo`; branch `experimental-pi-model-beads-guard`; HEAD `8878adb` (`docs(handoff): preserve graph contribution routing`).
- Pre-existing unrelated worktree changes are `M .mcp.json`, `?? .beads/`, and `?? CLAUDE.md.bak`; do not modify them.
- VMPI plan: `docs/plans/pi-model-beads-guard.md`, section `Cross-cutting containment: optional vmpi/Gondolin backend` and its integration, E2E, rollout, and final-success sections.
- Relevant implementation paths: `src/model-guard/model-identity.ts`, `beads-broker.ts`, `protocol.ts`, `broker-client.ts`, `broker-server.ts`, `pi-extension.ts`, tests beside them, `scripts/model-guard-broker.mjs`, and `scripts/model-guard-vmpi-smoke.mjs`.
- Supported exact model IDs are `glm-5.2` and `deepseek-v4-flash`; identity aliases or ambiguous metadata are rejected.
- Broker protocol v1 currently exposes only `ready`, `status`, and `claim`; it validates protocol version, request ID, capability token, model, operation, bead ID, frame size, and response correlation.
- Host authorization remains the source of truth. Beads state and live model identity must be revalidated immediately before mutation.
- VMPI/Gondolin source was inspected under `/tmp/vmpi-src` and `/tmp/gondolin-src`. Available APIs include `VmCheckpoint.load(...).resume(...)`, `VM.create`, `VM.exec`, `RealFSProvider`, `createHttpHooks`, and raw TCP `localServices` via synthetic DNS.
- Temporary tracer artifacts: `/tmp/vmpi-tracer-work/.vmpirc.json`, `/tmp/vmpi-tracer-state/base-checkpoint.qcow2`, `/tmp/vmpi-tracer-pi`, and `/tmp/vmpi-broker-work/.beads/issues.jsonl`. The temporary Beads fixture has `vmpi-0i1` assigned to `deepseek-v4-flash` and `vmpi-1rb` assigned to `glm-5.2`.
- Host prerequisites observed: `/dev/kvm` is absent; `/usr/bin/qemu-system-x86_64` exists; `vmpi` is not on `PATH`; no VMPI/Gondolin process is running.
- The current smoke command is intentionally infrastructure-gated and should report `KVM_UNAVAILABLE` before attempting a VM. Do not claim a live VM proof on this host.
- No VMPI-specific durable handoff existed before this file. The current session's handoff detector reported an incomplete Codex scan because nested `exec` calls are opaque; no handoff write was detected.

## 3) Progress So Far (what happened)

- Read the VMPI plan and identified required runtime, broker, mount, checkpoint, timeout, lock, session-merge, resource, security, observability, integration, E2E, and rollout deliverables.
- Inspected `beads-broker.ts`, `pi-extension.ts`, `model-identity.ts`, their focused tests, and the broker launcher/smoke script.
- Inspected installed VMPI and Gondolin declarations and implementation paths for checkpoint resume, VFS mounts, network hooks, local TCP services, and guest execution.
- Verified the sverklo branch and worktree state without modifying unrelated files.
- Attempted the focused model-guard Vitest command. It could not start because Vite tried to write `/home/gulp/src/sverklo/node_modules/.vite-temp/...` and the current sandbox exposed that path read-only. This is an environment restriction, not a passing or failing test result.
- Confirmed the existing temporary extension uses a fixed model, port, token, and `process.exit(0)`; it is only a tracer artifact and must not become production wiring.
- Confirmed the existing VMPI implementation constructs `pi` through `/bin/sh -c` and JSON-stringifies arguments. This does not satisfy the plan's argv-preserving requirement; metacharacter fuzzing must precede acceptance.

## 4) Effective Strategies (helpful)

- Strategy: inspect installed `.d.ts` files and compiled VMPI/Gondolin code before designing integration. Why it worked: it exposed the real checkpoint, VFS, raw-TCP, timeout, and execution seams instead of assuming a CLI-only API. Reuse it when implementing the backend wrapper.
- Strategy: keep authorization in the existing host broker and make VMPI only a transport/containment adapter. Why it worked: it preserves one policy path and makes direct-vMPI parity testable. Reuse it for every mutation and retry path.
- Strategy: treat `/dev/kvm` and `vmpi` availability as explicit infrastructure results. Why it worked: it prevents a missing VM prerequisite from being reported as functional success. Reuse it in integration test classification and rollout diagnostics.
- Strategy: separate temporary tracer artifacts from durable implementation. Why it worked: hardcoded endpoint material and one-shot smoke behavior remain visibly non-production. Reuse it while proving the first leaf.

## 5) Pitfalls and Anti-Patterns (harmful)

- Pitfall: treating a partial or opaque handoff scan as proof that no handoff exists. Why it failed: the Codex adapter cannot interpret nested `exec` writes. Avoid by recording the incomplete result and creating an explicit fresh handoff when needed.
- Pitfall: using fixed broker ports or capability tokens. Why it is unsafe: concurrent runs can collide and credentials can outlive the intended run. Avoid with an ephemeral loopback listener, fresh random token, and teardown revocation.
- Pitfall: using JSON quoting inside a shell as an argv transport. Why it is unsafe: shell metacharacters such as `$()`, backticks, semicolons, and newlines can still be interpreted. Avoid with a true argv-preserving guest API and adversarial tests.
- Pitfall: treating the existing checkpoint sidecar as compatibility metadata. Why it is incomplete: it currently contains only `createdAt`, not Pi, extension, guest-package, guard, or backend-policy fingerprints. Avoid by validating versioned metadata before resume.
- Pitfall: running full VMPI under current host conditions. Why it is misleading and potentially expensive: `/dev/kvm` is absent and VM startup could fall back to slow or resource-heavy emulation. Avoid until KVM is available and resource limits are explicit.

## 6) Open Loops

- Question / issue: where should `VmpiRun` live and how should the existing `vmpi` CLI be invoked without shell serialization? Blocking reason: no backend wrapper or safe argv seam exists yet. Suggested next probe: inspect VMPI's exported CLI entrypoint and determine whether a direct `VM.shell`/`VM.exec` argv route can launch Pi safely, or whether a small upstream-compatible wrapper is required.
- Question / issue: how should per-run broker endpoint metadata reach the guest extension? Blocking reason: the current extension has hardcoded port/token values. Suggested next probe: use a generated extension/config snapshot mounted into `/root/.pi`, with endpoint data passed through a bounded environment/config file that is removed during cleanup.
- Question / issue: how should checkpoint metadata be stored and atomically replaced? Blocking reason: Gondolin's checkpoint trailer has its own schema, while the current sidecar is only an ad hoc `createdAt` JSON file. Suggested next probe: define a versioned guard metadata sidecar keyed to the checkpoint and replace it atomically with the qcow2 checkpoint under an exclusive lock.
- Question / issue: what is the real live failure previously described as QEMU `io_uring` initialization? Blocking reason: no durable log or running process was found, and the current host lacks KVM. Suggested next probe: reproduce only after KVM is available, with bounded debug logs and no TCG fallback.
- Question / issue: focused tests need host execution or a writable checkout. Blocking reason: current sandbox cannot write sverklo's `node_modules/.vite-temp`. Suggested next probe: run the same focused command from an approved host context or a writable clone, and report the exact result.

## 7) Decision Ledger

- Decision: use the existing authenticated broker as the sole host mutation seam for direct and vMPI modes. Rationale: prevents policy divergence and keeps Beads authorization host-side. Tradeoff: the guest requires a narrowly allowlisted raw TCP route.
- Decision: fail closed when KVM or VMPI prerequisites are unavailable. Rationale: a slow fallback changes resource and isolation assumptions. Tradeoff: the integration lane is explicitly skipped/classified as infrastructure on this host.
- Decision: do not promote the temporary hardcoded smoke extension into production. Rationale: fixed credentials and endpoint values violate per-run isolation. Tradeoff: a generated extension/config path must be implemented.
- Decision: treat the current sverklo worktree as shared and preserve unrelated dirty files. Rationale: other work belongs to the user or peer agents. Tradeoff: validation must be scoped and cannot assume a clean tree.

## 8) Delta Update (for memory/playbook)

### Helpful (+)

- [vmpi-api-inspection] : Read installed VMPI/Gondolin declarations and compiled implementation before choosing the integration seam (count: 1)
- [infrastructure-gating] : Classify missing `/dev/kvm` and missing `vmpi` as explicit infrastructure results; never claim a live VM proof (count: 1)
- [broker-boundary] : Keep model authorization and Beads mutation on the host broker while treating VMPI as containment and transport (count: 1)

### Harmful (-)

- [argv-serialization] : JSON-stringifying arguments into `/bin/sh -c` is not argv preservation and must be covered by metacharacter fuzzing (count: 1)
- [credential-lifecycle] : Fixed broker ports or tokens in a VMPI smoke extension are not safe per-run credentials (count: 1)
- [checkpoint-trust] : A checkpoint timestamp alone cannot establish compatibility with Pi, extensions, guest packages, guard version, or backend policy (count: 1)

## 9) Next-Agent Brief

Read `/home/gulp/src/sverklo/docs/plans/pi-model-beads-guard.md`, then inspect `scripts/model-guard-broker.mjs`, `src/model-guard/broker-server.ts`, `src/model-guard/broker-client.ts`, and the VMPI/Gondolin APIs under `/tmp/vmpi-src` and `/tmp/gondolin-src`. Ignore the unrelated `.mcp.json`, `.beads/`, and `CLAUDE.md.bak` worktree changes. Start with a small `VmpiRun` lifecycle wrapper that creates an ephemeral broker endpoint and generated guest extension/config, but do not launch a VM until `/dev/kvm` and the `vmpi` runtime are available. Success for the next turn is a reviewed implementation shape plus a focused test-first tracer for endpoint generation, cleanup, capability revocation, and safe argv handling; a live VM result must be labeled infrastructure-blocked if KVM remains absent.
