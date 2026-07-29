import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleLookup } from "../server/tools/lookup.js";
import { Indexer } from "./indexer.js";

describe("Indexer mutation/read concurrency", () => {
  const roots: string[] = [];
  const indexers: Indexer[] = [];

  afterEach(() => {
    for (const indexer of indexers) {
      try {
        indexer.close();
      } catch {}
    }
    for (const root of roots) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the old complete snapshot visible until embeddings finish", async () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-concurrency-"));
    roots.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    const sourcePath = join(root, "src", "subject.ts");
    writeFileSync(
      sourcePath,
      "export function oldSymbol() { return 1; }\n",
    );

    const dataDir = join(root, ".index");
    mkdirSync(dataDir);
    const indexer = new Indexer({
      rootPath: root,
      name: "concurrency-fixture",
      dataDir,
      dbPath: join(dataDir, "index.db"),
    });
    indexers.push(indexer);
    await indexer.index();

    const originalEmbed = indexer.embed.bind(indexer);
    let releaseEmbedding!: () => void;
    const embeddingReleased = new Promise<void>((resolve) => {
      releaseEmbedding = resolve;
    });
    let mutationReachedEmbedding!: () => void;
    const mutationAtEmbedding = new Promise<void>((resolve) => {
      mutationReachedEmbedding = resolve;
    });
    vi.spyOn(indexer, "embed").mockImplementationOnce(async (texts) => {
      mutationReachedEmbedding();
      await embeddingReleased;
      return originalEmbed(texts);
    });

    writeFileSync(
      sourcePath,
      "export function newSymbol() { return 2; }\n",
    );
    const mutation = indexer.reindexFile(
      "src/subject.ts",
      sourcePath,
      "typescript",
    );
    await mutationAtEmbedding;

    try {
      const duringNew = await handleLookup(indexer, { symbol: "newSymbol" });
      const duringOld = await handleLookup(indexer, { symbol: "oldSymbol" });
      const duringStatus = indexer.getStatus();

      expect(duringNew).toContain("No results found");
      expect(duringOld).toContain("oldSymbol");
      expect(duringStatus.embeddings!.chunksEmbedded).toBe(
        duringStatus.chunkCount,
      );
    } finally {
      releaseEmbedding();
    }
    await mutation;

    const afterNew = await handleLookup(indexer, { symbol: "newSymbol" });
    const afterOld = await handleLookup(indexer, { symbol: "oldSymbol" });
    const afterStatus = indexer.getStatus();
    expect(afterNew).toContain("newSymbol");
    expect(afterOld).toContain("No results found");
    expect(afterStatus.embeddings!.chunksEmbedded).toBe(afterStatus.chunkCount);

    vi.spyOn(indexer, "embed").mockRejectedValueOnce(
      new Error("embedding unavailable"),
    );
    writeFileSync(
      sourcePath,
      "export function unpublishedSymbol() { return 3; }\n",
    );

    await expect(
      indexer.reindexFile(
        "src/subject.ts",
        sourcePath,
        "typescript",
      ),
    ).rejects.toThrow("embedding unavailable");

    const afterFailurePublished = await handleLookup(indexer, {
      symbol: "unpublishedSymbol",
    });
    const afterFailurePrevious = await handleLookup(indexer, {
      symbol: "newSymbol",
    });
    expect(afterFailurePublished).toContain("No results found");
    expect(afterFailurePrevious).toContain("newSymbol");
  });
});
