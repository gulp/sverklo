import type { ParsedChunk } from "../types/index.js";
import { SymbolRefStore } from "../storage/symbol-ref-store.js";
import { extractReferences } from "./symbol-extractor.js";
import { extractUncoveredReferences } from "./reference-coverage.js";

export interface IndexedChunk { chunkId: number; chunk: ParsedChunk }
export interface FileReference { sourceChunkId: number | null; targetName: string; line: number }

export function collectReferencesForFile(content: string, chunks: IndexedChunk[]): FileReference[] {
  const references: FileReference[] = [];
  for (const { chunkId, chunk } of chunks) {
    for (const ref of extractReferences(chunk.content, chunk.name)) {
      references.push({ sourceChunkId: chunkId, targetName: ref.name, line: chunk.startLine + ref.line });
    }
  }
  for (const ref of extractUncoveredReferences(content, chunks.map(({ chunk }) => chunk))) {
    references.push({ sourceChunkId: null, targetName: ref.name, line: ref.line });
  }
  return references;
}

export function insertCollectedReferences(store: SymbolRefStore, fileId: number, references: FileReference[]): void {
  for (const ref of references) store.insert(fileId, ref.sourceChunkId, ref.targetName, ref.line);
}
