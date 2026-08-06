import type { Database, Statement } from "./database.js";

export interface SymbolRef {
  id: number;
  source_file_id: number;
  source_chunk_id: number | null;
  target_name: string;
  line: number | null;
}

export interface ImpactResult {
  chunk_id: number | null;
  chunk_name: string | null;
  chunk_type: string;
  file_path: string;
  start_line: number;
  end_line: number;
  ref_line: number | null;
}

export class SymbolRefStore {
  private insertStmt: Statement;
  private deleteByChunkStmt: Statement;
  private deleteByFileStmt: Statement;
  private getImpactStmt: Statement;
  private getImpactContainingStmt: Statement;
  private getCallersStmt: Statement;
  private getAllStmt: Statement;
  private countStmt: Statement;

  constructor(private db: Database) {
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO symbol_refs
        (source_file_id, source_chunk_id, target_name, line)
      VALUES (?, ?, ?, ?)
    `);
    this.deleteByChunkStmt = db.prepare(
      "DELETE FROM symbol_refs WHERE source_chunk_id = ?",
    );
    this.deleteByFileStmt = db.prepare(
      "DELETE FROM symbol_refs WHERE source_file_id = ?",
    );
    this.getImpactStmt = db.prepare(`
      SELECT
        CASE WHEN c.id IS NULL THEN NULL ELSE sr.source_chunk_id END as chunk_id,
        c.name as chunk_name,
        CASE WHEN c.id IS NULL THEN 'file-range' ELSE c.type END as chunk_type,
        COALESCE(c.start_line, sr.line) as start_line,
        COALESCE(c.end_line, sr.line) as end_line,
        f.path as file_path,
        sr.line as ref_line
      FROM symbol_refs sr
      JOIN files f ON f.id = sr.source_file_id
      LEFT JOIN chunks c
        ON c.id = sr.source_chunk_id AND c.file_id = sr.source_file_id
      WHERE sr.target_name = ?
      ORDER BY f.pagerank DESC, f.path, sr.line
      LIMIT ?
    `);
    this.getImpactContainingStmt = db.prepare(`
      SELECT
        CASE WHEN c.id IS NULL THEN NULL ELSE sr.source_chunk_id END as chunk_id,
        c.name as chunk_name,
        CASE WHEN c.id IS NULL THEN 'file-range' ELSE c.type END as chunk_type,
        COALESCE(c.start_line, sr.line) as start_line,
        COALESCE(c.end_line, sr.line) as end_line,
        f.path as file_path,
        sr.line as ref_line
      FROM symbol_refs sr
      JOIN files f ON f.id = sr.source_file_id
      LEFT JOIN chunks c
        ON c.id = sr.source_chunk_id AND c.file_id = sr.source_file_id
      WHERE sr.target_name LIKE ? ESCAPE '\\'
      ORDER BY f.pagerank DESC, f.path, sr.line
      LIMIT ?
    `);
    this.getCallersStmt = db.prepare(
      "SELECT COUNT(*) as c FROM symbol_refs WHERE target_name = ?",
    );
    this.getAllStmt = db.prepare("SELECT * FROM symbol_refs");
    this.countStmt = db.prepare("SELECT COUNT(*) as c FROM symbol_refs");
  }

  insert(
    sourceFileId: number,
    sourceChunkId: number | null,
    targetName: string,
    line: number | null = null,
  ): void {
    this.insertStmt.run(sourceFileId, sourceChunkId, targetName, line);
  }

  deleteByChunk(chunkId: number): void {
    this.deleteByChunkStmt.run(chunkId);
  }

  deleteByFile(fileId: number): void {
    this.deleteByFileStmt.run(fileId);
  }

  getImpact(targetName: string, limit: number = 50): ImpactResult[] {
    return this.getImpactStmt.all(targetName, limit) as unknown as ImpactResult[];
  }

  getImpactContaining(targetName: string, limit: number = 50): ImpactResult[] {
    const escaped = targetName.replace(/[\\%_]/g, "\\$&");
    return this.getImpactContainingStmt.all(`%${escaped}%`, limit) as unknown as ImpactResult[];
  }

  getCallerCount(targetName: string): number {
    return (this.getCallersStmt.get(targetName) as { c: number }).c;
  }

  getGodNodeStats(
    excludeFileIds?: Set<number>,
  ): { target_name: string; ref_count: number; distinct_source_files: number }[] {
    const where = excludeFileIds && excludeFileIds.size > 0
      ? `WHERE sr.source_file_id NOT IN (${Array.from(excludeFileIds).map(() => "?").join(",")})`
      : "";
    const params = excludeFileIds && excludeFileIds.size > 0
      ? Array.from(excludeFileIds)
      : [];
    return this.db
      .prepare(
        `SELECT sr.target_name,
                COUNT(*) AS ref_count,
                COUNT(DISTINCT sr.source_file_id) AS distinct_source_files
         FROM symbol_refs sr
         ${where}
         GROUP BY sr.target_name`,
      )
      .all(...params) as { target_name: string; ref_count: number; distinct_source_files: number }[];
  }

  getAll(): SymbolRef[] {
    return this.getAllStmt.all() as unknown as SymbolRef[];
  }

  count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
