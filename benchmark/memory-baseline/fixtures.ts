import { createHash } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  readdirSync,
  readFileSync,
  statSync,
  existsSync,
  utimesSync,
} from "node:fs";
import { join, relative } from "node:path";

export type FixtureSize = "small" | "medium" | "large";

export interface FixtureSpec {
  size: FixtureSize;
  /** Number of .ts source files to generate. */
  fileCount: number;
  /** Exported functions per file (drives chunk count). */
  functionsPerFile: number;
}

/** Deterministic fixture sizes used by the baseline harness. */
export const FIXTURE_SPECS: Record<FixtureSize, FixtureSpec> = {
  small: { size: "small", fileCount: 12, functionsPerFile: 4 },
  medium: { size: "medium", fileCount: 80, functionsPerFile: 8 },
  // Large is still a real source tree; the 100k-embedding scenario uses a
  // separate synthetic DB so we do not pay ONNX cost for every vector.
  large: { size: "large", fileCount: 200, functionsPerFile: 12 },
};

function functionBody(fileIdx: number, fnIdx: number): string {
  return [
    `export function f${fileIdx}_${fnIdx}(x: number): number {`,
    `  const a = x + ${fnIdx};`,
    `  const b = a * ${fileIdx + 1};`,
    `  return b - ${fnIdx};`,
    `}`,
    "",
  ].join("\n");
}

function fileContents(fileIdx: number, functionsPerFile: number): string {
  const parts = [
    `// synthetic fixture file ${fileIdx}`,
    `export const FILE_ID_${fileIdx} = ${fileIdx};`,
    "",
  ];
  for (let fn = 0; fn < functionsPerFile; fn++) {
    parts.push(functionBody(fileIdx, fn));
  }
  if (fileIdx > 0) {
    parts.push(`import { f${fileIdx - 1}_0 } from "./mod_${fileIdx - 1}.js";`);
    parts.push(
      `export function bridge_${fileIdx}(): number { return f${fileIdx - 1}_0(${fileIdx}); }`
    );
  }
  return parts.join("\n") + "\n";
}

/** Write a deterministic fixture tree under rootDir/<size>/. Returns that path. */
export function materializeFixture(
  rootDir: string,
  size: FixtureSize,
  spec: FixtureSpec = FIXTURE_SPECS[size]
): string {
  const dir = join(rootDir, size);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  for (let i = 0; i < spec.fileCount; i++) {
    writeFileSync(
      join(dir, "src", `mod_${i}.ts`),
      fileContents(i, spec.functionsPerFile),
      "utf8"
    );
  }
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      { name: `sverklo-memfix-${size}`, type: "module", private: true },
      null,
      2
    ) + "\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "FIXTURE.json"),
    JSON.stringify({ size, ...spec, generator: "memory-baseline/fixtures" }, null, 2) +
      "\n",
    "utf8"
  );
  return dir;
}

export function materializeAllFixtures(rootDir: string): Record<FixtureSize, string> {
  mkdirSync(rootDir, { recursive: true });
  return {
    small: materializeFixture(rootDir, "small"),
    medium: materializeFixture(rootDir, "medium"),
    large: materializeFixture(rootDir, "large"),
  };
}

/** Stable content hash of every regular file under dir (path-relative, sorted). */
export function hashDirectory(dir: string): string {
  const hash = createHash("sha256");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) files.push(p);
    }
  };
  walk(dir);
  files.sort();
  for (const file of files) {
    const rel = relative(dir, file).split("\\").join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Touch function bodies so reindex sees changed content (mtime+hash). */
export function mutateFunctions(fixtureDir: string, targetChanges: number): number {
  const srcDir = join(fixtureDir, "src");
  const files = readdirSync(srcDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  let changed = 0;
  for (const file of files) {
    if (changed >= targetChanges) break;
    const path = join(srcDir, file);
    let content = readFileSync(path, "utf8");
    content = content.replace(/return b - (\d+);/g, (match, n) => {
      if (changed >= targetChanges) return match;
      changed += 1;
      return `return b - ${Number(n) + 1}; // mutated`;
    });
    writeFileSync(path, content, "utf8");
    const st = statSync(path);
    utimesSync(path, st.atime, new Date(st.mtimeMs + 1000));
  }
  return changed;
}

export function bumpMtimes(fixtureDir: string): void {
  const srcDir = join(fixtureDir, "src");
  if (!existsSync(srcDir)) return;
  for (const file of readdirSync(srcDir)) {
    const path = join(srcDir, file);
    const st = statSync(path);
    utimesSync(path, st.atime, new Date(Date.now() + 1000));
  }
}
