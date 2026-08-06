import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Indexer } from "./indexer.js";
import type { ParsedChunk } from "../types/index.js";
import type { ProjectConfig } from "../types/index.js";
import { handleFindReferences } from "../server/tools/find-references.js";
import { handleImpact } from "../server/tools/impact.js";
import { extractUncoveredReferences } from "./reference-coverage.js";
import { createDatabase, getStoredFingerprint } from "../storage/database.js";

function chunk(startLine: number, endLine: number): ParsedChunk {
  return {
    type: "function",
    name: "covered",
    signature: null,
    startLine,
    endLine,
    content: "",
  };
}

describe("extractUncoveredReferences", () => {
  it("reports calls outside chunks with absolute source lines", () => {
    const content = [
      "import { createWorkspaceLock } from './lock.js';",
      "",
      "function covered() {",
      "  return createWorkspaceLock();",
      "}",
      "",
      "const first = createWorkspaceLock();",
      "const second = createWorkspaceLock();",
    ].join("\n");

    expect(
      extractUncoveredReferences(content, [chunk(3, 5)])
    ).toEqual([
      { name: "createWorkspaceLock", line: 7 },
      { name: "createWorkspaceLock", line: 8 },
    ]);
  });

  it("does not emit a file-owned duplicate for a covered call", () => {
    const content = "function covered() {\n  return createWorkspaceLock();\n}";

    expect(extractUncoveredReferences(content, [chunk(1, 3)])).toEqual([]);
  });

  it("merges overlapping and adjacent spans deterministically", () => {
    const content = [
      "const before = createWorkspaceLock();",
      "const covered = createWorkspaceLock();",
      "const after = createWorkspaceLock();",
    ].join("\n");

    expect(
      extractUncoveredReferences(content, [chunk(2, 2), chunk(2, 3), chunk(3, 3)])
    ).toEqual([{ name: "createWorkspaceLock", line: 1 }]);
  });

  it("handles declaration-only, callback, import-adjacent, and symbol-free lines", () => {
    expect(
      extractUncoveredReferences("declare function helper(): void;", [])
    ).toEqual([]);
    expect(
      extractUncoveredReferences("export default function* helper(): void;", [])
    ).toEqual([]);
    expect(
      extractUncoveredReferences("run(onComplete);", [])
    ).toEqual([{ name: "run", line: 1 }, { name: "onComplete", line: 1 }]);
    expect(
      extractUncoveredReferences(
        "import { createWorkspaceLock } from './lock.mjs';\nconst lock = createWorkspaceLock();",
        [],
      )
    ).toEqual([{ name: "createWorkspaceLock", line: 2 }]);
    expect(extractUncoveredReferences("const value = 42;", [])).toEqual([]);
  });
});

describe("uncovered references in the indexer", () => {
  it("indexes, reports, and incrementally removes file-range callers", async () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-reference-index-"));
    const sourcePath = join(root, "scheduler.mjs");
    const removedPath = join(root, "removed.mjs");
    const fixtureLines = Array.from({ length: 240 }, () => "// scheduler fixture filler");
    fixtureLines[0] = "import { createWorkspaceLock } from './lock.mjs';";
    fixtureLines[2] = "export function scheduler() {";
    fixtureLines[3] = "  return true;";
    fixtureLines[4] = "}";
    fixtureLines[237] = "const first = createWorkspaceLock();";
    fixtureLines[239] = "const second = createWorkspaceLock();";
    const initial = fixtureLines.join("\n");
    const config: ProjectConfig = {
      rootPath: root,
      name: "reference-index",
      dataDir: root,
      dbPath: join(root, "index.db"),
      lockPath: join(root, "index.lock"),
    };
    writeFileSync(sourcePath, initial, "utf8");
    writeFileSync(removedPath, "export const removed = true;\n", "utf8");

    const indexer = new Indexer(config);
    try {
      const fakeEmbedder = {
        name: "test",
        dimensions: 4,
        embed: async (texts: string[]) =>
          texts.map(() => new Float32Array([1, 0, 0, 0])),
      };
      const mutable = indexer as unknown as {
        embeddingProvider: typeof fakeEmbedder;
        embed: (texts: string[]) => Promise<Float32Array[]>;
      };
      mutable.embeddingProvider = fakeEmbedder;
      mutable.embed = fakeEmbedder.embed;

      await indexer.index();
      const file = indexer.fileStore.getByPath("scheduler.mjs");
      expect(file).toBeDefined();
      const fileId = file!.id;
      const initialChunks = indexer.chunkStore.getByFile(fileId);
      const initialEmbeddings = indexer.embeddingStore.getAll();
      const initialSearch = indexer.chunkStore.searchFts("scheduler", 10);
      const initialImpact = indexer.symbolRefStore.getImpact("createWorkspaceLock", 10);
      expect(initialImpact.map((ref) => ref.ref_line)).toEqual([238, 240]);
      expect(initialImpact.every((ref) => ref.chunk_type === "file-range")).toBe(true);

      const refs = await handleFindReferences(indexer, { symbol: "createWorkspaceLock" });
      expect(refs).toContain("### scheduler.mjs");
      expect(refs).toContain("L238: createWorkspaceLock");
      expect(refs).toContain("L240: createWorkspaceLock");
      const substringRefs = await handleFindReferences(indexer, {
        symbol: "createWorkspace",
        exact: false,
      });
      expect(substringRefs).toContain("L238: createWorkspace [file-range]");
      expect(substringRefs).toContain("L240: createWorkspace [file-range]");
      const impact = handleImpact(indexer, { symbol: "createWorkspaceLock" });
      expect(impact).toContain("L238 — file-range");
      expect(impact).toContain("L240 — file-range");
      expect(impact).not.toContain("function createWorkspaceLock");

      const updated = initial.replace("const second = createWorkspaceLock();", "const second = true;");
      writeFileSync(sourcePath, updated, "utf8");
      await indexer.reindexFile("scheduler.mjs", sourcePath, "javascript");
      expect(indexer.symbolRefStore.getImpact("createWorkspaceLock", 10).map((ref) => ref.ref_line)).toEqual([238]);
      expect(indexer.chunkStore.getByFile(fileId)).toEqual(initialChunks);
      expect(indexer.embeddingStore.getAll()).toEqual(initialEmbeddings);
      expect(indexer.chunkStore.searchFts("scheduler", 10)).toEqual(initialSearch);

      mutable.embed = async () => {
        throw new Error("forced embedding failure");
      };
      writeFileSync(sourcePath, initial, "utf8");
      await expect(
        indexer.reindexFile("scheduler.mjs", sourcePath, "javascript")
      ).rejects.toThrow("Reindex failed for scheduler.mjs");
      expect(indexer.symbolRefStore.getImpact("createWorkspaceLock", 10).map((ref) => ref.ref_line)).toEqual([238]);

      unlinkSync(removedPath);
      writeFileSync(sourcePath, `${initial}\n`, "utf8");
      await expect(indexer.index()).rejects.toThrow("forced embedding failure");
      expect(indexer.fileStore.getByPath("removed.mjs")).toBeDefined();
      expect(indexer.symbolRefStore.getImpact("createWorkspaceLock", 10).map((ref) => ref.ref_line)).toEqual([238]);
    } finally {
      indexer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not stamp a provider fingerprint when the first index fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-reference-fingerprint-"));
    const sourcePath = join(root, "main.mjs");
    writeFileSync(sourcePath, "export const value = true;\n", "utf8");
    const config: ProjectConfig = {
      rootPath: root,
      name: "reference-fingerprint",
      dataDir: root,
      dbPath: join(root, "index.db"),
      lockPath: join(root, "index.lock"),
    };
    const indexer = new Indexer(config);
    try {
      const fakeEmbedder = {
        name: "test",
        dimensions: 4,
        embed: async () => {
          throw new Error("forced first-index failure");
        },
      };
      const mutable = indexer as unknown as {
        embeddingProvider: typeof fakeEmbedder;
      };
      mutable.embeddingProvider = fakeEmbedder;

      await expect(indexer.index()).rejects.toThrow("forced first-index failure");
      const db = createDatabase(config.dbPath);
      try {
        expect(getStoredFingerprint(db)).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      indexer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
