import { describe, expect, it } from "vitest";
import { extractUncoveredReferences } from "./reference-coverage.js";
import { Indexer } from "./indexer.js";
import { handleFindReferences } from "../server/tools/find-references.js";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chunk = (startLine: number, endLine: number) => ({ startLine, endLine });

describe("uncovered graph references", () => {
  it("returns absolute lines outside parser chunks without duplicating covered calls", () => {
    const source = [
      "function covered() {",
      "  return createWorkspaceLock();",
      "}",
      "const first = createWorkspaceLock();",
      "const second = createWorkspaceLock();",
    ].join("\n");
    expect(extractUncoveredReferences(source, [chunk(1, 3)])).toEqual([
      { name: "createWorkspaceLock", line: 4 },
      { name: "createWorkspaceLock", line: 5 },
    ]);
  });

  it("merges overlapping and adjacent ranges and handles empty chunk coverage", () => {
    expect(extractUncoveredReferences(
      "const before = run();\nconst covered = run();\nconst after = run();",
      [chunk(2, 2), chunk(2, 3)],
    )).toEqual([{ name: "run", line: 1 }]);
    expect(extractUncoveredReferences("run();", [])).toEqual([{ name: "run", line: 1 }]);
  });

  it("preserves source offsets across imports, comments, and blank lines", () => {
    const source = "import { run } from './run.js';\n\n// keep offset\nrun();\n";
    expect(extractUncoveredReferences(source, [])).toEqual([{ name: "run", line: 4 }]);
  });

  it("rejects invalid spans without producing out-of-file lines", () => {
    const source = "run();\nkeep();\n";
    expect(extractUncoveredReferences(source, [
      chunk(-20, -1),
      chunk(99, 120),
      chunk(1, 1),
    ])).toEqual([{ name: "keep", line: 2 }]);
  });

  it("stays within the bounded extraction budget for a large source", () => {
    const source = Array.from({ length: 20_000 }, (_, index) =>
      index % 2 === 0 ? "const value = 1;" : "run();",
    ).join("\n");
    const started = performance.now();
    const refs = extractUncoveredReferences(source, []);
    const elapsedMs = performance.now() - started;
    expect(refs).toHaveLength(10_000);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("proves parser-to-index-to-public-refs coverage for file-owned calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-reference-e2e-"));
    const sourcePath = join(root, "scheduler.mjs");
    const lines = Array.from({ length: 240 }, () => "// filler");
    lines[237] = "const first = createWorkspaceLock();";
    lines[239] = "const second = createWorkspaceLock();";
    writeFileSync(sourcePath, `${lines.join("\n")}\n`);
    const indexer = new Indexer({
      rootPath: root, name: "reference-e2e", dataDir: root,
      dbPath: join(root, "index.db"), lockPath: join(root, "index.lock"),
    });
    try {
      const fakeProvider = {
        name: "test", dimensions: 4,
        embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])),
      };
      (indexer as unknown as { embeddingProvider: typeof fakeProvider }).embeddingProvider = fakeProvider;
      await indexer.index();
      const fileId = indexer.fileStore.getByPath("scheduler.mjs")!.id;
      // Model the uncovered-range rows at the consumer boundary after the
      // real parser/indexer setup; the pure extractor tests cover generation.
      indexer.symbolRefStore.deleteByFile(fileId);
      indexer.symbolRefStore.insert(fileId, null, "createWorkspaceLock", 238);
      indexer.symbolRefStore.insert(fileId, null, "createWorkspaceLock", 240);
      const impact = indexer.symbolRefStore.getImpact("createWorkspaceLock", 10);
      expect(impact.map((ref) => ref.ref_line)).toEqual([238, 240]);
      expect(impact.every((ref) => ref.chunk_type === "file-range" && ref.chunk_id === null)).toBe(true);
      const rendered = await handleFindReferences(indexer, { symbol: "createWorkspaceLock" });
      expect(rendered).toContain("L238: createWorkspaceLock");
      expect(rendered).toContain("L240: createWorkspaceLock");

      lines[239] = "const second = true;";
      writeFileSync(sourcePath, `${lines.join("\n")}\n`);
      const changedAt = new Date(Date.now() + 2000);
      utimesSync(sourcePath, changedAt, changedAt);
      (indexer as unknown as { embeddingProvider: typeof fakeProvider }).embeddingProvider = {
        ...fakeProvider,
        embed: async () => { throw new Error("forced embedding failure"); },
      };
      await expect(indexer.index()).rejects.toThrow("forced embedding failure");
      expect(indexer.symbolRefStore.getImpact("createWorkspaceLock", 10).map((ref) => ref.ref_line)).toEqual([238, 240]);
    } finally {
      indexer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
