import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceError } from "../utils/resource-errors.js";
import { getProjectConfig } from "../utils/config.js";
import {
  INDEX_CHECKPOINTS,
  indexTransactionFailed,
  rollbackFileSavepoint,
  rollbackOpenTransaction,
} from "./index-transaction.js";
import { Indexer } from "./indexer.js";

describe("index-transaction rollback visibility", () => {
  it("rollbackOpenTransaction succeeds silently when ROLLBACK works", () => {
    const db = { exec: vi.fn() };
    rollbackOpenTransaction(db, { operation: "index" });
    expect(db.exec).toHaveBeenCalledWith("ROLLBACK");
  });

  it("rollbackOpenTransaction surfaces ROLLBACK failure as INDEX_TRANSACTION_FAILED", () => {
    const db = {
      exec: vi.fn(() => {
        throw new Error("cannot rollback");
      }),
    };
    const original = new Error("embed failed");
    try {
      rollbackOpenTransaction(db, {
        operation: "index",
        originalError: original,
        checkpoint: INDEX_CHECKPOINTS.commit,
      });
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ResourceError);
      const re = err as ResourceError;
      expect(re.code).toBe("INDEX_TRANSACTION_FAILED");
      expect(re.details.rollback_failed).toBe(true);
      expect(re.details.checkpoint).toBe(INDEX_CHECKPOINTS.commit);
      expect(re.details.rollback_error).toMatchObject({
        message: "cannot rollback",
      });
      expect(re.details.original_error).toMatchObject({
        message: "embed failed",
      });
      expect(re.cause).toBe(original);
    }
  });

  it("rollbackFileSavepoint surfaces savepoint ROLLBACK failure", () => {
    const db = {
      exec: vi.fn((sql: string) => {
        if (sql.startsWith("ROLLBACK TO")) throw new Error("sp missing");
      }),
    };
    expect(() =>
      rollbackFileSavepoint(db, {
        operation: "index",
        originalError: new Error("parse boom"),
      }),
    ).toThrow(ResourceError);
    try {
      rollbackFileSavepoint(db, {
        operation: "index",
        originalError: new Error("parse boom"),
      });
    } catch (err) {
      const re = err as ResourceError;
      expect(re.code).toBe("INDEX_TRANSACTION_FAILED");
      expect(re.details.checkpoint).toBe(INDEX_CHECKPOINTS.fileReplace);
      expect(re.details.rollback_failed).toBe(true);
    }
  });

  it("indexTransactionFailed never looks success-shaped", () => {
    const err = indexTransactionFailed("reindex_file", "failed", new Error("x"), {
      failed_files: [{ path: "a.ts", errorCode: "Error" }],
    });
    expect(err.code).toBe("INDEX_TRANSACTION_FAILED");
    expect(err.message).toBe("failed");
  });
});

describe("index transaction checkpoints (integration)", () => {
  let tmpRoot: string;
  let indexer: Indexer;
  const fileRel = "src/lib.ts";

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sverklo-index-txn-"));
    mkdirSync(join(tmpRoot, "src"), { recursive: true });
    writeFileSync(
      join(tmpRoot, fileRel),
      [
        "export function greet(name: string): string {",
        "  return `hi ${name}`;",
        "}",
      ].join("\n"),
      "utf-8",
    );
    indexer = new Indexer(getProjectConfig(tmpRoot));
    await indexer.index();
  });

  afterEach(() => {
    try {
      indexer.close();
    } catch {
      /* ignore */
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("embed failure rolls back file work and subsequent reindex succeeds", async () => {
    const beforeChunks = indexer.chunkStore.count();
    const beforeEmbeddings = indexer.embeddingStore.count();
    expect(beforeChunks).toBeGreaterThan(0);

    writeFileSync(
      join(tmpRoot, fileRel),
      [
        "export function greet(name: string): string {",
        "  return `hello ${name}`;",
        "}",
        "export function shout(name: string): string {",
        "  return greet(name).toUpperCase();",
        "}",
      ].join("\n"),
      "utf-8",
    );

    const embed = indexer.embed.bind(indexer);
    indexer.embed = async () => {
      throw new Error("forced embed failure");
    };

    await expect(
      indexer.reindexFile(fileRel, join(tmpRoot, fileRel), "typescript"),
    ).rejects.toMatchObject({ code: "INDEX_TRANSACTION_FAILED" });

    expect(indexer.chunkStore.count()).toBe(beforeChunks);
    expect(indexer.embeddingStore.count()).toBe(beforeEmbeddings);

    indexer.embed = embed;
    await indexer.reindexFile(fileRel, join(tmpRoot, fileRel), "typescript");
    expect(indexer.chunkStore.count()).toBeGreaterThanOrEqual(beforeChunks);
    expect(indexer.embeddingStore.count()).toBeGreaterThanOrEqual(beforeEmbeddings);
  });
});
