import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createDatabase,
  CURRENT_DATA_VERSION,
  getDataVersion,
  setDataVersion,
} from "./database.js";

describe("migration compatibility gate (sverklo-1ht.7.3)", () => {
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("reopens a current v11 fixture without changing file-owned references", () => {
    root = mkdtempSync(join(tmpdir(), "sverklo-current-v11-"));
    const dbPath = join(root, "index.db");
    const db = createDatabase(dbPath);
    db.exec("INSERT INTO files (id, path, language, hash, last_modified, size_bytes, indexed_at) VALUES (1, 'src/a.ts', 'typescript', 'h', 1, 12, 1)");
    db.exec("INSERT INTO symbol_refs (source_file_id, source_chunk_id, target_name, line) VALUES (1, NULL, 'uncoveredCall', 42)");
    setDataVersion(db, CURRENT_DATA_VERSION);
    db.close();

    const reopened = createDatabase(dbPath);
    expect(getDataVersion(reopened)).toBe(CURRENT_DATA_VERSION);
    expect(reopened.prepare("SELECT source_file_id, source_chunk_id, target_name, line FROM symbol_refs").all()).toEqual([
      { source_file_id: 1, source_chunk_id: null, target_name: "uncoveredCall", line: 42 },
    ]);
    expect(reopened.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    reopened.close();
  });

  it("preserves a lossy legacy table when migration detects row loss", () => {
    root = mkdtempSync(join(tmpdir(), "sverklo-legacy-rollback-"));
    const dbPath = join(root, "index.db");
    mkdirSync(root, { recursive: true });
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, language TEXT,
        hash TEXT NOT NULL, last_modified INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
        pagerank REAL DEFAULT 0, indexed_at INTEGER NOT NULL);
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL,
        type TEXT NOT NULL, name TEXT, signature TEXT, start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL, content TEXT NOT NULL, description TEXT, token_count INTEGER NOT NULL);
      CREATE TABLE symbol_refs (id INTEGER PRIMARY KEY,
        source_chunk_id INTEGER NOT NULL, target_name TEXT NOT NULL, line INTEGER);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('data_version', '10');
      INSERT INTO symbol_refs VALUES (7, 999, 'mustSurvive', 9);
    `);
    legacy.close();

    expect(() => createDatabase(dbPath)).toThrow(/would lose rows/);

    const afterFailure = new DatabaseSync(dbPath);
    expect(afterFailure.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='symbol_refs'").get()).toEqual({ name: "symbol_refs" });
    expect(afterFailure.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='symbol_refs_legacy'").get()).toBeUndefined();
    expect(afterFailure.prepare("SELECT id, source_chunk_id, target_name, line FROM symbol_refs").all()).toEqual([
      { id: 7, source_chunk_id: 999, target_name: "mustSurvive", line: 9 },
    ]);
    afterFailure.close();
  });

  it("preserves legacy duplicate references whose line is unknown", () => {
    root = mkdtempSync(join(tmpdir(), "sverklo-legacy-null-refs-"));
    const dbPath = join(root, "index.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, language TEXT,
        hash TEXT NOT NULL, last_modified INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
        pagerank REAL DEFAULT 0, indexed_at INTEGER NOT NULL);
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL,
        type TEXT NOT NULL, name TEXT, signature TEXT, start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL, content TEXT NOT NULL, description TEXT, token_count INTEGER NOT NULL);
      CREATE TABLE symbol_refs (id INTEGER PRIMARY KEY, source_chunk_id INTEGER NOT NULL,
        target_name TEXT NOT NULL, line INTEGER);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO files VALUES (1, 'a.ts', 'ts', 'h', 0, 1, 0, 0);
      INSERT INTO chunks VALUES (2, 1, 'function', 'f', NULL, 1, 2, 'x', NULL, 1);
      INSERT INTO symbol_refs VALUES (3, 2, 'same', NULL);
      INSERT INTO symbol_refs VALUES (4, 2, 'same', NULL);
    `);
    legacy.close();

    const migrated = createDatabase(dbPath);
    expect(migrated.prepare("SELECT id, line FROM symbol_refs ORDER BY id").all()).toEqual([
      { id: 3, line: null },
      { id: 4, line: null },
    ]);
    migrated.close();
  });
});
