import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BRANCH_ONLY_SYMBOL,
  PARENT_ONLY_SYMBOL,
  WORKTREE_BRANCH,
  createWorktreeDifferentialFixture,
  type WorktreeFixture,
} from "./worktree-fixture.js";
import { clearWorktreeListCache, listWorktrees } from "./worktree.js";
import { resolveRepoSelector } from "./repo-target.js";

describe("worktree differential fixture (sverklo-c66.5 harness)", () => {
  let fixture: WorktreeFixture | null = null;

  afterEach(() => {
    clearWorktreeListCache();
    fixture?.destroy();
    fixture = null;
  });

  it("builds main vs worktree with disjoint symbols and tears down", () => {
    fixture = createWorktreeDifferentialFixture();
    const parentSrc = readFileSync(join(fixture.mainPath, "parent.ts"), "utf8");
    const branchSrc = readFileSync(join(fixture.worktreePath, "branch.ts"), "utf8");
    expect(parentSrc).toContain(PARENT_ONLY_SYMBOL);
    expect(branchSrc).toContain(BRANCH_ONLY_SYMBOL);
    expect(existsSync(join(fixture.worktreePath, "parent.ts"))).toBe(false);
    expect(existsSync(join(fixture.mainPath, "branch.ts"))).toBe(false);

    const listed = listWorktrees(fixture.mainPath, { bypassCache: true });
    expect(listed.kind).toBe("ok");
    if (listed.kind === "ok") {
      const branches = listed.entries.map((e) => e.branch).filter(Boolean);
      expect(branches).toEqual(expect.arrayContaining(["main", WORKTREE_BRANCH]));
    }

    const resolved = resolveRepoSelector(`fixture@${WORKTREE_BRANCH}`, {
      getRegistry: () => ({
        fixture: {
          name: "fixture",
          path: fixture!.mainPath,
          lastIndexed: "",
        },
      }),
      bypassCache: true,
      pathExists: (p) => existsSync(p),
      canonicalPath: (p) => p,
    });
    expect(resolved.kind).toBe("ok");
    if (resolved.kind === "ok") {
      expect(resolved.target.path).toBe(fixture.worktreePath);
      expect(resolved.target.worktree).toBe(WORKTREE_BRANCH);
    }

    const root = fixture.root;
    fixture.destroy();
    fixture = null;
    expect(existsSync(root)).toBe(false);
  });
});
