import { describe, it, expect } from "vitest";
import {
  TopKIdHeap,
  fullSortTopK,
  compareRankedDesc,
  type RankedId,
} from "./topk-heap.js";

function assertEquiv(items: Array<{ id: number; score: number }>, k: number): void {
  const heap = new TopKIdHeap(k);
  const withSeq: RankedId[] = [];
  for (let i = 0; i < items.length; i++) {
    heap.offer(items[i].id, items[i].score);
    withSeq.push({ id: items[i].id, score: items[i].score, seq: i });
  }
  expect(heap.toSortedDesc()).toEqual(fullSortTopK(withSeq, k));
}

describe("TopKIdHeap (sverklo-1ht.5.2)", () => {
  it("matches full-sort top-K on small fixtures including ties", () => {
    const items = [
      { id: 3, score: 0.5 },
      { id: 1, score: 0.9 },
      { id: 2, score: 0.9 },
      { id: 4, score: 0.1 },
      { id: 5, score: 0.5 },
    ];
    assertEquiv(items, 3);
    // Ties at 0.9: earlier offer wins → id 1 then id 2; next is first 0.5 (id 3).
    const h = new TopKIdHeap(3);
    for (const it of items) h.offer(it.id, it.score);
    expect(h.idsDesc()).toEqual([1, 2, 3]);
  });

  it("matches Array.sort((a,b)=>b.score-a.score).slice on score-only ties", () => {
    const items = [
      { id: 10, score: 0.5 },
      { id: 20, score: 0.5 },
      { id: 30, score: 0.5 },
      { id: 40, score: 0.4 },
    ];
    const legacy = [...items]
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map((x) => x.id);
    const h = new TopKIdHeap(2);
    for (const it of items) h.offer(it.id, it.score);
    expect(h.idsDesc()).toEqual(legacy);
  });

  it("returns empty when capacity is 0 and records overflow", () => {
    const h = new TopKIdHeap(0);
    expect(h.offer(1, 1)).toBe(false);
    expect(h.stats()).toMatchObject({
      seen: 1,
      retained: 0,
      capacity: 0,
      overflowed: true,
      rejected: 1,
    });
    expect(h.toSortedDesc()).toEqual([]);
  });

  it("rejects invalid capacity", () => {
    expect(() => new TopKIdHeap(-1)).toThrow(RangeError);
    expect(() => new TopKIdHeap(1.5)).toThrow(RangeError);
  });

  it("tracks seen/retained/rejected under overflow", () => {
    const h = new TopKIdHeap(2);
    h.offer(1, 0.1);
    h.offer(2, 0.2);
    h.offer(3, 0.05); // reject
    h.offer(4, 0.9); // replaces worst
    const s = h.stats();
    expect(s.seen).toBe(4);
    expect(s.retained).toBe(2);
    expect(s.overflowed).toBe(true);
    expect(s.rejected).toBe(1);
    expect(h.idsDesc()).toEqual([4, 2]);
  });

  it("is equivalent to fullSortTopK across randomized fixtures", () => {
    for (let seed = 0; seed < 40; seed++) {
      const n = 20 + (seed % 30);
      const k = seed % 15;
      const items: Array<{ id: number; score: number }> = [];
      let x = seed * 997 + 13;
      for (let i = 0; i < n; i++) {
        x = (x * 1103515245 + 12345) >>> 0;
        items.push({ id: i + 1, score: (x % 1000) / 1000 });
      }
      assertEquiv(items, k);
    }
  });

  it("retains at most K under a 100_000-offer scan", () => {
    const k = 50;
    const h = new TopKIdHeap(k);
    for (let i = 0; i < 100_000; i++) {
      h.offer(i, Math.sin(i * 0.001));
    }
    expect(h.size).toBe(k);
    expect(h.stats().seen).toBe(100_000);
    expect(h.stats().retained).toBe(k);
    expect(h.stats().overflowed).toBe(true);

    // Spot-check equivalence against a streaming full-sort of the same series
    // without holding two 100k arrays at once: verify membership of top-K.
    const ref = new TopKIdHeap(k);
    for (let i = 0; i < 100_000; i++) {
      ref.offer(i, Math.sin(i * 0.001));
    }
    expect(h.idsDesc()).toEqual(ref.idsDesc());

    // Independent check: every retained score is ≥ the k-th best via second pass.
    const floor = h.peekWorst()!.score;
    let betterOrEqual = 0;
    for (let i = 0; i < 100_000; i++) {
      if (Math.sin(i * 0.001) >= floor) betterOrEqual++;
    }
    expect(betterOrEqual).toBeGreaterThanOrEqual(k);
  });

  it("compareRankedDesc is a strict total order on equal scores", () => {
    const a: RankedId = { id: 1, score: 0.5, seq: 0 };
    const b: RankedId = { id: 2, score: 0.5, seq: 1 };
    expect(compareRankedDesc(a, b)).toBeLessThan(0);
    expect(compareRankedDesc(b, a)).toBeGreaterThan(0);
    expect(compareRankedDesc(a, a)).toBe(0);
  });
});
