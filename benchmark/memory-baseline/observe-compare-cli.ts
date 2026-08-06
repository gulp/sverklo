#!/usr/bin/env node
/**
 * CLI for observe-mode go/no-go comparison (sverklo-1ht.9.1).
 *
 *   npm run bench:observe-compare -- --observe observe.json --baseline r0.json [--out report.json]
 *
 * Exit: 0 = go, 1 = no-go / usage / incomplete.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { compareObserveToBaseline } from "./observe-compare.ts";
import type { BaselineReport } from "./types.ts";

function parseArgs(argv: string[]) {
  let observe: string | null = null;
  let baseline: string | null = null;
  let out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--observe") observe = argv[++i] ?? null;
    else if (a === "--baseline") baseline = argv[++i] ?? null;
    else if (a === "--out") out = argv[++i] ?? null;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: bench:observe-compare --observe observe.json --baseline r0.json [--out report.json]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!observe || !baseline) {
    throw new Error("--observe and --baseline are required");
  }
  return { observe, baseline, out };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const observe = JSON.parse(readFileSync(args.observe, "utf8")) as BaselineReport;
  const baseline = JSON.parse(readFileSync(args.baseline, "utf8")) as BaselineReport;
  const report = compareObserveToBaseline(observe, baseline);
  const text = JSON.stringify(report, null, 2) + "\n";
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, text);
  }
  process.stdout.write(text);
  process.exit(report.decision === "go" ? 0 : 1);
}

try {
  main();
} catch (err) {
  console.error("[observe-compare]", err instanceof Error ? err.message : err);
  process.exit(1);
}
