import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  findOrphanIndexDirs,
  reclaimOrphanIndexes,
  ReclaimLivenessUnknownError,
} from "./worktree-reclaim.js";

function dataDirFor(dataRoot: string, repoPath: string): string {
  const hash = createHash("sha256").update(repoPath).digest("hex").slice(0, 12);
  return join(dataRoot, `repo-${hash}`);
}

describe("worktree-reclaim (sverklo-c66.4)", () => {
  it("dry-run lists orphans and confirm deletes only unreachable paths", () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-reclaim-"));
    const dataRoot = join(root, "data");
    mkdirSync(dataRoot);
    const repoPath = join(root, "repo");
    mkdirSync(repoPath);

    const liveDir = dataDirFor(dataRoot, repoPath);
    mkdirSync(liveDir);
    writeFileSync(join(liveDir, "index.db"), "live");

    const orphanDir = join(dataRoot, "gone-aaaaaaaaaaaa");
    mkdirSync(orphanDir);
    writeFileSync(join(orphanDir, "index.db"), "dead");

    const deps = {
      dataRoot,
      getRegistry: () => ({
        demo: { name: "demo", path: repoPath, lastIndexed: "" },
      }),
      listWorktrees: () => ({ kind: "ok" as const, entries: [] }),
      projectDataDir: (p: string) => dataDirFor(dataRoot, p),
    };

    const orphans = findOrphanIndexDirs(deps);
    expect(orphans.map((o) => o.dataDir)).toEqual([orphanDir]);
    expect(orphans.every((o) => o.dataDir !== liveDir)).toBe(true);

    const dry = reclaimOrphanIndexes({ confirm: false, deps });
    expect(dry.dryRun).toBe(true);
    expect(dry.deleted).toEqual([]);
    expect(existsSync(orphanDir)).toBe(true);
    expect(existsSync(liveDir)).toBe(true);

    const confirmed = reclaimOrphanIndexes({ confirm: true, deps });
    expect(confirmed.deleted).toEqual([orphanDir]);
    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(liveDir)).toBe(true);

    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["timeout", false],
    ["timeout", true],
    ["git_failed", false],
    ["git_failed", true],
    ["git_not_found", false],
    ["git_not_found", true],
  ] as const)(
    "fails closed when Git liveness is %s (confirm=%s)",
    (reason, confirm) => {
      const root = mkdtempSync(join(tmpdir(), "sverklo-reclaim-unknown-"));
      const dataRoot = join(root, "data");
      const repoPath = join(root, "repo");
      const worktreePath = join(root, "worktree");
      mkdirSync(dataRoot);
      mkdirSync(repoPath);
      mkdirSync(worktreePath);
      const liveWorktreeDir = join(dataRoot, "worktree-bbbbbbbbbbbb");
      mkdirSync(liveWorktreeDir);
      writeFileSync(join(liveWorktreeDir, "index.db"), "must-preserve");

      const deps = {
        dataRoot,
        getRegistry: () => ({
          demo: { name: "demo", path: repoPath, lastIndexed: "" },
        }),
        listWorktrees: () => ({ kind: "error" as const, reason }),
        projectDataDir: (path: string) =>
          path === worktreePath ? liveWorktreeDir : join(dataRoot, "main"),
      };

      expect(() => reclaimOrphanIndexes({ confirm, deps })).toThrow(
        ReclaimLivenessUnknownError,
      );
      expect(existsSync(liveWorktreeDir)).toBe(true);
      expect(existsSync(join(liveWorktreeDir, "index.db"))).toBe(true);
      rmSync(root, { recursive: true, force: true });
    },
  );
});
