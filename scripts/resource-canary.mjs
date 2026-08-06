#!/usr/bin/env node

/**
 * Cheap, no-write bounded-runtime canary.
 *
 * It uses only synthetic in-memory components. It never opens a repository,
 * creates an index database, starts a watcher, or sends network traffic.
 * Build first so imports resolve from dist/.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IndexerPoolEntry } from "../dist/src/registry/indexer-lease.js";
import { RetrievalBudgetGuard } from "../dist/src/search/retrieval-budget.js";
import {
  beginLifecycle,
  resetLifecycleMetricsForTest,
} from "../dist/src/telemetry/lifecycle.js";
import {
  collectResourceDiagnostics,
  resetResourceRuntimeSnapshotForTest,
  setResourceRuntimeSnapshot,
} from "../dist/src/telemetry/resource-diagnostics.js";

const artifactDir = process.env.SVERKLO_CANARY_ARTIFACT_DIR
  ? (mkdirSync(process.env.SVERKLO_CANARY_ARTIFACT_DIR, { recursive: true }), process.env.SVERKLO_CANARY_ARTIFACT_DIR)
  : mkdtempSync(join(tmpdir(), "sverklo-resource-canary-"));
const artifactPath = join(artifactDir, "canary.json");

function writeArtifact(value) {
  writeFileSync(artifactPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

try {
  resetLifecycleMetricsForTest();
  resetResourceRuntimeSnapshotForTest();
  const lifecycle = beginLifecycle("resource_canary", "/synthetic/canary");

  const entry = new IndexerPoolEntry({ repoKey: "synthetic-canary" });
  const lease = entry.acquireLease();
  lease.release();
  entry.beginEviction();

  const retrieval = new RetrievalBudgetGuard({
    maxCandidates: 3,
    deadlineAtMs: Date.now() + 5_000,
    onExceed: "mark",
    operation: "resource_canary",
  });
  for (let i = 0; i < 3; i++) retrieval.observe();
  const bounded = retrieval.observe() === false && retrieval.snapshot.incomplete;

  setResourceRuntimeSnapshot({
    residentIndexers: 0,
    leaseCount: 0,
    candidatesSeen: retrieval.snapshot.candidates_seen,
    candidatesRetained: 0,
  });
  const event = lifecycle.finish({
    outcome: "ok",
    phase: "canary",
    candidates_seen: retrieval.snapshot.candidates_seen,
    candidates_retained: 0,
  });
  const diagnostics = collectResourceDiagnostics();
  const artifact = {
    schema_version: 1,
    canary: "resource",
    no_write: true,
    bounded_retrieval: bounded,
    lease_released: entry.getLeaseCount() === 0,
    entry_state: entry.getState(),
    terminal_event: event.event === "request_finished",
    request_id: event.request_id,
    health: diagnostics.health,
    pressure: diagnostics.pressure,
    artifact_path: artifactPath,
  };
  if (!artifact.bounded_retrieval || !artifact.lease_released || !artifact.terminal_event) {
    throw new Error("resource canary invariant failed");
  }
  writeArtifact(artifact);
  console.log(JSON.stringify(artifact));
} catch (error) {
  const failure = {
    schema_version: 1,
    canary: "resource",
    no_write: true,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    artifact_path: artifactPath,
  };
  writeArtifact(failure);
  console.error(JSON.stringify(failure));
  process.exitCode = 1;
}
