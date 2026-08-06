# Observe mode (sverklo-1ht.9.1)

`SVERKLO_RESOURCE_MODE=observe` is phase-0 rollout: **legacy admission behavior**
(no hard pool/embed rejection) while **all diagnostics remain active** and are
scored against the configured bounded budgets.

## Behavior

| Knob | Bounded | Observe | Legacy |
|------|---------|---------|--------|
| Pool / embed admission | Enforced | Not enforced | Not enforced |
| Diagnostic pressure gauges | Configured budgets | Configured budgets | Configured budgets |
| Startup line | `admission_enforced=1` | `admission_enforced=0` + observe warning | rollback warning |

Configured budgets still come from `SVERKLO_MAX_RESIDENT_INDEXERS`,
`SVERKLO_EMBED_MAX_*`, and `SVERKLO_RETRIEVAL_MAX_CANDIDATES`. Observe lifts only
the **enforced** ceilings used by `IndexerPool` / embedding admission.

Retrieval candidate admission remains independent via `SVERKLO_RETRIEVAL_MODE`.

## Startup

```text
[resource] resource_mode=observe admission_enforced=0 ...
[sverklo:warning] resource_mode=observe: admission limits not enforced; diagnostics compare against configured budgets (phase-0 observe)
```

Telemetry counter: `observe_mode_starts` (lifecycle).

## Baseline comparison

1. Capture an R0 / bounded baseline (or prior observe run):

```bash
npm run bench:memory-baseline -- --smoke --out /tmp/sverklo-r0.json
```

2. Run the same harness under observe:

```bash
SVERKLO_RESOURCE_MODE=observe npm run bench:memory-baseline -- --smoke --out /tmp/sverklo-observe.json
```

3. Compare (go / no-go; fail closed on incomplete or incomparable reports):

```bash
npm run bench:observe-compare -- --observe /tmp/sverklo-observe.json --baseline /tmp/sverklo-r0.json --out /tmp/sverklo-observe-gonogo.json
```

Archive the JSON triad (`r0`, `observe`, `gonogo`) with the release notes.
A `no-go` decision means do not promote bounded enforcement for that fixture class
until regressions are classified.
