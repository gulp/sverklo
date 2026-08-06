/**
 * Bounded Top-K candidate heap (sverklo-1ht.5.2).
 *
 * Retains at most `capacity` scored ids without materializing a full
 * score array. Ordering matches a stable full-sort then slice on
 * `(score desc, offer-order asc)` — the same contract as
 * `arr.sort((a,b) => b.score - a.score).slice(0, K)` under a stable sort.
 *
 * Internally a binary min-heap of the retained set keyed by "worstness"
 * (worst at root) so rejecting a worse candidate is O(1) and accepting
 * a better one is O(log K).
 */

export interface RankedId {
  id: number;
  score: number;
  /** Monotonic offer index; earlier offers win ties (stable-sort semantics). */
  seq: number;
}

export interface TopKStats {
  /** Total offer() calls, including rejected ones. */
  seen: number;
  /** Current heap size (≤ capacity). */
  retained: number;
  /** Configured maximum retained rows. */
  capacity: number;
  /** True when at least one offer was rejected because the heap was full. */
  overflowed: boolean;
  /** How many offers were rejected after the heap reached capacity. */
  rejected: number;
}

/**
 * Compare for descending rank order (best first).
 * Deterministic: score desc, then earlier offer seq, then lower id.
 */
export function compareRankedDesc(a: RankedId, b: RankedId): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.id - b.id;
}

/** True when `a` should rank strictly above `b`. */
export function ranksAbove(a: RankedId, b: RankedId): boolean {
  return compareRankedDesc(a, b) < 0;
}

/** True when `a` is strictly worse than `b` (ranks below). */
function isWorse(a: RankedId, b: RankedId): boolean {
  return compareRankedDesc(a, b) > 0;
}

/**
 * Full-sort reference used in tests and as the behavioral contract for
 * small fixtures. Not for production retrieval of large corpora.
 */
export function fullSortTopK(
  items: readonly RankedId[],
  capacity: number
): RankedId[] {
  if (capacity <= 0) return [];
  return [...items].sort(compareRankedDesc).slice(0, capacity);
}

export class TopKIdHeap {
  private readonly heap: RankedId[] = [];
  private readonly capacity: number;
  private seen = 0;
  private rejected = 0;

  constructor(capacity: number) {
    if (!Number.isFinite(capacity) || !Number.isInteger(capacity) || capacity < 0) {
      throw new RangeError(
        `TopKIdHeap capacity must be a non-negative integer, got ${capacity}`
      );
    }
    this.capacity = capacity;
  }

  get size(): number {
    return this.heap.length;
  }

  stats(): TopKStats {
    return {
      seen: this.seen,
      retained: this.heap.length,
      capacity: this.capacity,
      overflowed: this.rejected > 0,
      rejected: this.rejected,
    };
  }

  /**
   * Offer a scored id. Returns true when the id is retained in the heap
   * (either newly inserted or replacing the previous worst).
   */
  offer(id: number, score: number): boolean {
    const seq = this.seen;
    this.seen++;
    if (this.capacity === 0) {
      this.rejected++;
      return false;
    }

    const item: RankedId = { id, score, seq };

    if (this.heap.length < this.capacity) {
      this.heap.push(item);
      this.bubbleUp(this.heap.length - 1);
      return true;
    }

    // Heap full: keep only if strictly better than the current worst.
    if (!ranksAbove(item, this.heap[0])) {
      this.rejected++;
      return false;
    }
    this.heap[0] = item;
    this.bubbleDown(0);
    return true;
  }

  /** Best-first copy of retained items (does not mutate the heap). */
  toSortedDesc(): RankedId[] {
    return [...this.heap].sort(compareRankedDesc);
  }

  /** Best-first ids only. */
  idsDesc(): number[] {
    return this.toSortedDesc().map((r) => r.id);
  }

  /** Worst retained item, or undefined when empty. */
  peekWorst(): RankedId | undefined {
    return this.heap[0];
  }

  private bubbleUp(i: number): void {
    const heap = this.heap;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!isWorse(heap[i], heap[parent])) break;
      const tmp = heap[i];
      heap[i] = heap[parent];
      heap[parent] = tmp;
      i = parent;
    }
  }

  private bubbleDown(i: number): void {
    const heap = this.heap;
    const n = heap.length;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let worst = i;
      if (left < n && isWorse(heap[left], heap[worst])) worst = left;
      if (right < n && isWorse(heap[right], heap[worst])) worst = right;
      if (worst === i) break;
      const tmp = heap[i];
      heap[i] = heap[worst];
      heap[worst] = tmp;
      i = worst;
    }
  }
}
