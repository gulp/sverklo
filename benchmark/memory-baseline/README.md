# Memory / performance baseline harness (`sverklo-1ht.1.1`)

Phase-0 observability for the memory-bounded runtime plan
([docs/plans/memory-bounded-runtime.md](../../docs/plans/memory-bounded-runtime.md)).

## What it measures

Machine-readable JSON with:

- Node version, CPU model/count, platform/arch
- Embedding provider/model/dimensions
- Fixture SHA-256, concurrency, configured resource budgets (or `legacy_unbounded`)
- Per-scenario RSS, heap, FD count, latency p50/p95, phase timings

Scenarios:

| Name | Intent |
|---|---|
| `fixture_sizes` | Materialize small/medium/large synthetic repos + record SHA |
| `repo_switch_10` | Open/index/close 10 repos for 2 cycles; RSS growth |
| `incremental_1000_chunks` | Cold index then mutate ~1000 functions and reindex |
| `retrieval_100k_embeddings` | Synthetic 100k×384 embeddings + `getAllWithMeta` scan |
| `topk_retrieval` | Hybrid search latency after warm-up |
| `cancellation` | Probe cancel API (records unsupported if absent) |
| `noop_index` | Repeated no-op `index()` latency |

Incomplete measurements **fail closed** (non-zero exit). A capability that is
not available may be accepted only as an explicit `ENVIRONMENTAL_SKIP` with a
structured reason; unclassified unsupported paths fail the run. Every stated
RSS/latency target is enforced by the runner, not merely emitted as metadata.

## Run

Requires a built `dist/` (`npm run build`) because scenarios import compiled modules
(Node strip-types cannot load `src/` parameter properties).

```bash
# Full baseline (can take several minutes; needs ONNX model cache)
npm run bench:memory-baseline -- --out /tmp/mem-baseline-1.json

# Second run + comparability check
npm run bench:memory-baseline -- --out /tmp/mem-baseline-2.json --compare /tmp/mem-baseline-1.json

# Smoke (scaled-down counts for local iteration)
npm run bench:memory-baseline -- --smoke --out /tmp/mem-baseline-smoke.json

# Optional: expose GC for tighter RSS samples
node --expose-gc --experimental-strip-types --no-warnings benchmark/memory-baseline/run.ts --smoke
```

## Tests

```bash
npm test -- benchmark/memory-baseline/validate.test.ts
```
