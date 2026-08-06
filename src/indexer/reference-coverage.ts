import type { ParsedChunk } from "../types/index.js";
import { extractReferences } from "./symbol-extractor.js";

export interface UncoveredReference {
  name: string;
  line: number;
}

interface LineRange {
  start: number;
  end: number;
}

/**
 * Extract graph references from source lines not represented by retrieval
 * chunks. The returned line numbers are one-based and absolute to the file.
 */
export function extractUncoveredReferences(
  content: string,
  chunks: Pick<ParsedChunk, "startLine" | "endLine">[],
): UncoveredReference[] {
  const lines = content.split("\n");
  if (lines.length === 0) return [];

  const covered = mergeRanges(
    chunks
      .map(({ startLine, endLine }) => ({
        start: Math.max(1, startLine),
        end: Math.min(lines.length, endLine),
      }))
      .filter(({ start, end }) => start <= end),
  );
  const result: UncoveredReference[] = [];
  let nextLine = 1;

  for (const range of covered) {
    if (nextLine < range.start) {
      appendRange(result, lines, nextLine, range.start - 1);
    }
    nextLine = Math.max(nextLine, range.end + 1);
  }
  if (nextLine <= lines.length) {
    appendRange(result, lines, nextLine, lines.length);
  }

  return result;
}

function appendRange(
  result: UncoveredReference[],
  lines: string[],
  startLine: number,
  endLine: number,
): void {
  const content = lines.slice(startLine - 1, endLine).join("\n");
  const refs = extractReferences(content);
  for (const ref of refs) {
    const sourceLine = lines[startLine - 1 + ref.line];
    const declaration = sourceLine.match(
      /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
    );
    if (declaration?.[1] === ref.name) continue;
    result.push({ name: ref.name, line: startLine + ref.line });
  }
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}
