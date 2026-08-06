import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "./database.js";
import { SymbolRefStore } from "./symbol-ref-store.js";
import { insertReferencesForFile } from "../indexer/reference-indexing.js";

describe("SymbolRefStore file-owned references", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("returns file-range provenance and counts its source file", () => {
    root = mkdtempSync(join(tmpdir(), "sverklo-symbol-refs-"));
    const db = createDatabase(join(root, "index.db"));
    db.prepare(
      "INSERT INTO files (id, path, language, hash, last_modified, size_bytes, indexed_at) VALUES (1, 'src/scheduler.test.mjs', 'javascript', '', 0, 10, 0)",
    ).run();

    const refs = new SymbolRefStore(db);
    refs.insert(1, null, "createWorkspaceLock", 238);
    refs.insert(1, null, "createWorkspaceLock", 240);

    expect(refs.getImpact("createWorkspaceLock", 10)).toEqual([
      {
        chunk_id: null,
        chunk_name: null,
        chunk_type: "file-range",
        file_path: "src/scheduler.test.mjs",
        start_line: 238,
        end_line: 238,
        ref_line: 238,
      },
      {
        chunk_id: null,
        chunk_name: null,
        chunk_type: "file-range",
        file_path: "src/scheduler.test.mjs",
        start_line: 240,
        end_line: 240,
        ref_line: 240,
      },
    ]);
    expect(refs.getGodNodeStats()).toEqual([
      { target_name: "createWorkspaceLock", ref_count: 2, distinct_source_files: 1 },
    ]);

    db.close();
  });

  it("extracts graph-only references without creating embeddings", () => {
    const db = createDatabase(":memory:");
    db.prepare(
      "INSERT INTO files (id, path, language, hash, last_modified, size_bytes, indexed_at) VALUES (1, 'src/a.ts', 'typescript', '', 0, 10, 0)",
    ).run();
    db.prepare(
      "INSERT INTO chunks (id, file_id, type, name, signature, start_line, end_line, content, description, token_count) VALUES (2, 1, 'function', 'run', NULL, 1, 1, 'function run() {}', NULL, 1)",
    ).run();

    insertReferencesForFile(
      new SymbolRefStore(db),
      1,
      "function run() {}\nconst caller = createWorkspaceLock();",
      [{
        chunkId: 2,
        chunk: {
          type: "function",
          name: "run",
          signature: null,
          startLine: 1,
          endLine: 1,
          content: "function run() {}",
        },
      }],
    );

    expect(db.prepare("SELECT COUNT(*) AS c FROM embeddings").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM symbol_refs").get()).toEqual({ c: 1 });
    db.close();
  });

  it("does not trust a chunk id that belongs to another source file", () => {
    const db = createDatabase(":memory:");
    db.exec(`
      INSERT INTO files (id, path, language, hash, last_modified, size_bytes, indexed_at)
        VALUES (1, 'src/owner.ts', 'typescript', '', 0, 10, 0),
               (2, 'src/other.ts', 'typescript', '', 0, 10, 0);
      INSERT INTO chunks (id, file_id, type, name, signature, start_line, end_line, content, description, token_count)
        VALUES (3, 2, 'function', 'other', NULL, 10, 12, 'other()', NULL, 1);
    `);
    const refs = new SymbolRefStore(db);
    refs.insert(1, 3, "target", 11);

    expect(refs.getImpact("target")).toEqual([{
      chunk_id: null,
      chunk_name: null,
      chunk_type: "file-range",
      file_path: "src/owner.ts",
      start_line: 11,
      end_line: 11,
      ref_line: 11,
    }]);
    db.close();
  });

  it("escapes LIKE wildcards for substring graph lookups", () => {
    const db = createDatabase(":memory:");
    db.exec(`
      INSERT INTO files (id, path, language, hash, last_modified, size_bytes, indexed_at)
        VALUES (1, 'src/a.ts', 'typescript', '', 0, 10, 0);
    `);
    const refs = new SymbolRefStore(db);
    refs.insert(1, null, "a%b", 1);
    refs.insert(1, null, "axb", 2);

    expect(refs.getImpactContaining("a%", 10).map((ref) => ref.ref_line)).toEqual([1]);
    db.close();
  });
});
