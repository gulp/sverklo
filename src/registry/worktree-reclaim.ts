/**
 * Explicit reclaim of orphaned ~/.sverklo index directories (sverklo-c66.4).
 *
 * Never automatic. Only targets directories whose repository path is no longer
 * reachable via the registry (or its live git worktrees).
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { getRegistry } from "./registry.js";
import { listWorktrees } from "./worktree.js";
import { getProjectConfig } from "../utils/config.js";

const DATA_ROOT = join(homedir(), ".sverklo");
const INDEX_DIR_RE = /^(.+)-[0-9a-f]{12}$/i;

export interface OrphanIndexDir {
  dataDir: string;
  sizeBytes: number;
}

export interface ReclaimDeps {
  getRegistry?: typeof getRegistry;
  listWorktrees?: typeof listWorktrees;
  dataRoot?: string;
  /** Override index data-dir derivation (tests). */
  projectDataDir?: (repoPath: string) => string;
}

export class ReclaimLivenessUnknownError extends Error {
  readonly code = "INDEX_RECLAIM_LIVENESS_UNKNOWN" as const;

  constructor(repoPath: string, reason: string) {
    super(
      `Cannot safely reclaim indexes for "${repoPath}": Git worktree liveness is unknown (${reason}). ` +
        "Retry after the repository and Git are available; no indexes were deleted.",
    );
    this.name = "ReclaimLivenessUnknownError";
  }
}

function dataDirFor(repoPath: string, deps: ReclaimDeps): string {
  return (deps.projectDataDir ?? ((p) => getProjectConfig(p).dataDir))(repoPath);
}

export function collectLiveIndexDataDirs(deps: ReclaimDeps = {}): Set<string> {
  const getRepos = deps.getRegistry ?? getRegistry;
  const list = deps.listWorktrees ?? listWorktrees;
  const live = new Set<string>();

  for (const entry of Object.values(getRepos())) {
    if (!existsSync(entry.path)) continue;
    live.add(dataDirFor(entry.path, deps));
    const listed = list(entry.path);
    if (listed.kind !== "ok") {
      // A non-repository registry entry has no worktrees, but every other
      // failure leaves liveness unknown. Reclaim must fail closed rather than
      // interpreting an unavailable Git process as proof of absence.
      if (listed.reason !== "not_a_git_repository") {
        throw new ReclaimLivenessUnknownError(entry.path, listed.reason);
      }
      continue;
    }
    for (const wt of listed.entries) {
      if (existsSync(wt.path)) {
        live.add(dataDirFor(wt.path, deps));
      }
    }
  }
  return live;
}

function dirSizeBytes(dir: string): number {
  try {
    let total = 0;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        const st = statSync(p);
        total += st.isFile() ? st.size : 0;
      } catch {
        /* ignore */
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/** Index dirs under ~/.sverklo that are not tied to any live repo/worktree path. */
export function findOrphanIndexDirs(deps: ReclaimDeps = {}): OrphanIndexDir[] {
  const root = deps.dataRoot ?? DATA_ROOT;
  if (!existsSync(root)) return [];
  const live = collectLiveIndexDataDirs(deps);
  const orphans: OrphanIndexDir[] = [];

  for (const name of readdirSync(root)) {
    if (!INDEX_DIR_RE.test(name)) continue;
    const dataDir = join(root, name);
    try {
      if (!statSync(dataDir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!existsSync(join(dataDir, "index.db"))) continue;
    if (live.has(dataDir)) continue;
    orphans.push({ dataDir, sizeBytes: dirSizeBytes(dataDir) });
  }

  orphans.sort((a, b) => a.dataDir.localeCompare(b.dataDir));
  return orphans;
}

export interface ReclaimResult {
  dryRun: boolean;
  orphans: OrphanIndexDir[];
  deleted: string[];
}

/**
 * Reclaim orphaned index directories. Without `confirm`, only reports candidates
 * (no deletions). Never deletes a directory whose repo path still resolves
 * via the registry/worktree live set.
 */
export function reclaimOrphanIndexes(options: {
  confirm: boolean;
  deps?: ReclaimDeps;
}): ReclaimResult {
  const orphans = findOrphanIndexDirs(options.deps);
  const deleted: string[] = [];
  if (options.confirm) {
    const live = collectLiveIndexDataDirs(options.deps);
    for (const orphan of orphans) {
      if (live.has(orphan.dataDir)) continue;
      rmSync(orphan.dataDir, { recursive: true, force: true });
      deleted.push(orphan.dataDir);
    }
  }
  return { dryRun: !options.confirm, orphans, deleted };
}
