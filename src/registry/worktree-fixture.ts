/**
 * Isolated git worktree fixture for differential selector proofs (sverklo-c66.5).
 *
 * Creates a real git repository under an isolated HOME-friendly temp tree,
 * adds a linked worktree that deletes `parentOnlySymbol` and adds
 * `branchOnlySymbol`, and tears down deterministically (including on failure).
 *
 * Does not touch the developer's real `~/.sverklo` or network remotes.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PARENT_ONLY_SYMBOL = "parentOnlySymbol";
export const BRANCH_ONLY_SYMBOL = "branchOnlySymbol";
export const WORKTREE_BRANCH = "pr-worktree";

export interface WorktreeFixture {
  /** Temp root (contains `main/` and `wt/`). */
  root: string;
  /** Primary checkout path (registered repo). */
  mainPath: string;
  /** Linked worktree path (not registered). */
  worktreePath: string;
  /** Branch name used for the worktree. */
  branch: string;
  destroy(): void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "sverklo-fixture",
      GIT_AUTHOR_EMAIL: "fixture@sverklo.test",
      GIT_COMMITTER_NAME: "sverklo-fixture",
      GIT_COMMITTER_EMAIL: "fixture@sverklo.test",
    },
  }).trim();
}

/**
 * Build the differential fixture described by sverklo-c66.5.
 *
 * main: exports parentOnlySymbol
 * worktree branch: deletes that file, adds branchOnlySymbol
 */
export function createWorktreeDifferentialFixture(
  opts: { prefix?: string } = {},
): WorktreeFixture {
  const root = mkdtempSync(join(tmpdir(), opts.prefix ?? "sverklo-wt-fix-"));
  const mainPath = join(root, "main");
  const worktreePath = join(root, "wt");
  mkdirSync(mainPath);

  try {
    git(mainPath, ["init", "-b", "main"]);
    git(mainPath, ["config", "user.email", "fixture@sverklo.test"]);
    git(mainPath, ["config", "user.name", "sverklo-fixture"]);

    writeFileSync(
      join(mainPath, "parent.ts"),
      `export function ${PARENT_ONLY_SYMBOL}() { return 1; }\n`,
    );
    writeFileSync(join(mainPath, "shared.ts"), "export function shared() { return true; }\n");
    git(mainPath, ["add", "."]);
    git(mainPath, ["commit", "-m", "main: parentOnlySymbol"]);

    git(mainPath, ["worktree", "add", "-b", WORKTREE_BRANCH, worktreePath]);
    rmSync(join(worktreePath, "parent.ts"), { force: true });
    writeFileSync(
      join(worktreePath, "branch.ts"),
      `export function ${BRANCH_ONLY_SYMBOL}() { return 1; }\n`,
    );
    git(worktreePath, ["add", "-A"]);
    git(worktreePath, ["commit", "-m", "pr: swap symbols"]);

    return {
      root,
      mainPath,
      worktreePath,
      branch: WORKTREE_BRANCH,
      destroy() {
        try {
          if (existsSync(mainPath)) {
            try {
              git(mainPath, ["worktree", "remove", "--force", worktreePath]);
            } catch {
              /* best-effort */
            }
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}
