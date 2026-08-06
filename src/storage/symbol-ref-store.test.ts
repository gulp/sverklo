import { describe, expect, it } from "vitest";
import { createDatabase } from "./database.js";
import { SymbolRefStore } from "./symbol-ref-store.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("file-owned symbol references", () => {
  it("returns file-range provenance and escapes substring wildcards", () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-symbol-ref-"));
    const db = createDatabase(join(root, "index.db"));
    try {
      db.prepare("INSERT INTO files (path, language, hash, last_modified, size_bytes, indexed_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("src/scheduler.ts", "typescript", "hash", 1, 42, Date.now());
      db.prepare("INSERT INTO files (path, language, hash, last_modified, size_bytes, indexed_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("src/other.ts", "typescript", "hash", 1, 42, Date.now());
      const fileId = (db.prepare("SELECT id FROM files WHERE path = ?").get("src/scheduler.ts") as { id: number }).id;
      const otherId = (db.prepare("SELECT id FROM files WHERE path = ?").get("src/other.ts") as { id: number }).id;
      const refs = new SymbolRefStore(db);
      refs.insert(fileId, null, "createWorkspaceLock", 240);
      refs.insert(otherId, null, "createWorkspaceLockExtra", 12);
      expect(refs.getImpact("createWorkspaceLock")).toEqual([expect.objectContaining({
        chunk_id: null, chunk_type: "file-range", file_path: "src/scheduler.ts", ref_line: 240,
      })]);
      expect(refs.getImpactContaining("createWorkspace%", 10)).toEqual([]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails loudly when a legacy row has no resolvable source chunk", () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-symbol-ref-migration-"));
    const dbPath = join(root, "index.db");
    const current = createDatabase(dbPath);
    current.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP INDEX IF EXISTS idx_symrefs_source");
    raw.exec("DROP INDEX IF EXISTS idx_symrefs_file");
    raw.exec("DROP INDEX IF EXISTS idx_symrefs_target");
    raw.exec("ALTER TABLE symbol_refs RENAME TO symbol_refs_backup");
    raw.exec("CREATE TABLE symbol_refs (id INTEGER PRIMARY KEY, source_chunk_id INTEGER NOT NULL, target_name TEXT NOT NULL, line INTEGER)");
    raw.prepare("INSERT INTO symbol_refs VALUES (?, ?, ?, ?)").run(1, 999, "orphan", 4);
    raw.close();
    expect(() => createDatabase(dbPath)).toThrow(/would lose rows/);
    rmSync(root, { recursive: true, force: true });
  });
});
