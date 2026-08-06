#!/usr/bin/env node
/**
 * Memory / performance baseline harness (sverklo-1ht.1.1).
 *
 * Usage:
 *   npm run bench:memory-baseline
 *   npm run bench:memory-baseline -- --smoke
 *   npm run bench:memory-baseline -- --out report.json --compare previous.json
 *
 * Exit codes:
 *   0 — complete validated report
 *   1 — usage / validation / scenario failure (fail closed)
 *   2 — compare mode: reports not comparable or incomplete
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createScenarioContext,
  destroyScenarioContext,
  runAllScenarios,
} from "./scenarios.ts";
import { hostMeta, readBudgetsFromEnv } from "./measure.ts";
import { reportsComparable, validateReport } from "./validate.ts";
import {
  HARNESS_VERSION,
  type BaselineReport,
} from "./types.ts";
import { isEnvironmentalSkip } from "./criteria.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(resolve(__dirname, "../../package.json"), "utf8")
) as { version: string };

function parseArgs(argv: string[]) {
  let smoke = false;
  let out: string | null = null;
  let compare: string | null = null;
  let concurrency = 1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--smoke") smoke = true;
    else if (a === "--out") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("--out requires a file path");
      }
      out = next;
    } else if (a === "--compare") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("--compare requires a file path");
      }
      compare = next;
    } else if (a === "--concurrency") {
      const next = argv[++i];
      concurrency = Number(next);
      if (!Number.isFinite(concurrency) || concurrency < 1) {
        throw new Error("--concurrency must be a positive number");
      }
    } else if (a === "--help" || a === "-h") {
      console.log(`Usage: bench:memory-baseline [--smoke] [--out file] [--compare file] [--concurrency N]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return { smoke, out, compare, concurrency };
}

function embeddingDimensionsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SVERKLO_EMBEDDING_DIMS;
  if (raw === undefined || raw === "") return 384;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    throw new Error(`SVERKLO_EMBEDDING_DIMS must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const started_at = new Date().toISOString();
  const ctx = createScenarioContext(args.smoke ? "smoke" : "full");

  let scenarios;
  try {
    scenarios = await runAllScenarios(ctx);
  } finally {
    destroyScenarioContext(ctx);
  }

  const finished_at = new Date().toISOString();
  const host = hostMeta();

  let report: BaselineReport = {
    schema_version: 1,
    kind: "sverklo-memory-baseline",
    environment: {
      ...host,
      embedding_provider: process.env.SVERKLO_EMBEDDING_PROVIDER ?? "default",
      embedding_model:
        process.env.SVERKLO_EMBEDDING_MODEL ?? "all-MiniLM-L6-v2",
      embedding_dimensions: embeddingDimensionsFromEnv(),
      concurrency: args.concurrency,
      fixture_sha256: ctx.fixtureSha,
      budgets: readBudgetsFromEnv(),
      sverklo_version: pkg.version,
      started_at,
      finished_at,
      harness_version: HARNESS_VERSION,
    },
    scenarios,
    validation: { complete: false, missing_fields: [], errors: [] },
  };

  report = validateReport(report);

  const json = JSON.stringify(report, null, 2);
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, json + "\n", "utf8");
  }
  // Always emit machine-readable JSON on stdout (last) for piping.
  console.log(json);

  if (!report.validation.complete) {
    console.error(
      "[memory-baseline] FAIL closed: incomplete measurements",
      report.validation
    );
    return 1;
  }

  const failed = report.scenarios.filter((s) => !s.ok && !isEnvironmentalSkip(s));
  const skipped = report.scenarios.filter((s) => isEnvironmentalSkip(s));
  if (failed.length > 0) {
    console.error(
      "[memory-baseline] scenario failures:",
      failed.map((s) => `${s.name}: ${s.error}`)
    );
    return 1;
  }

  if (skipped.length > 0) {
    console.error(
      "[memory-baseline] environmental skips:",
      skipped.map((s) => `${s.name}: ${s.error}`)
    );
  }

  if (args.compare) {
    const prev = JSON.parse(readFileSync(args.compare, "utf8")) as BaselineReport;
    const prevValidated = validateReport(prev);
    if (!prevValidated.validation.complete) {
      console.error("[memory-baseline] compare target incomplete", prevValidated.validation);
      return 2;
    }
    const diffs = reportsComparable(report, prevValidated);
    if (diffs.length > 0) {
      console.error("[memory-baseline] reports not comparable:", diffs);
      return 2;
    }
    console.error("[memory-baseline] compare OK: environment/fixture metadata match");
  }

  console.error("[memory-baseline] OK");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[memory-baseline] fatal:", err);
    process.exit(1);
  });
