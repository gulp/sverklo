/**
 * Pure worktree enumeration and `repo@worktree` selector resolution.
 *
 * No HTTP/MCP wiring here — callers build user-facing messages from the
 * typed failure values. See bead `sverklo-c66.1`.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

export type ParseSelectorResult =
  | { kind: "bare"; repo: string }
  | { kind: "worktree"; repo: string; selector: string }
  | { kind: "error"; reason: SelectorErrorReason; raw: string };

export type SelectorErrorReason =
  | "empty"
  | "empty_selector"
  | "dangling_at"
  | "leading_at";

export type ResolveWorktreeResult =
  | { kind: "resolved"; entry: WorktreeEntry; path: string }
  | { kind: "not_found"; selector: string; candidates: WorktreeEntry[] }
  | {
      kind: "ambiguous";
      selector: string;
      matches: WorktreeEntry[];
    }
  | { kind: "invalid_selector"; selector: string; reason: string };

export type ListWorktreesResult =
  | { kind: "ok"; entries: WorktreeEntry[] }
  | {
      kind: "error";
      reason:
        | "git_not_found"
        | "not_a_git_repository"
        | "timeout"
        | "git_failed";
      detail?: string;
    };

const CACHE_TTL_MS = 2_000;

interface CacheEntry {
  expiresAt: number;
  result: ListWorktreesResult;
}

const listCache = new Map<string, CacheEntry>();

/** Test seam — clear the 2s listWorktrees cache. */
export function clearWorktreeListCache(): void {
  listCache.clear();
}

function pruneExpiredCache(nowMs: number): void {
  for (const [key, entry] of listCache) {
    if (entry.expiresAt <= nowMs) listCache.delete(key);
  }
}

export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  const blocks = text.replace(/\r\n/g, "\n").split(/\n\n+/);

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;

    let path: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let bare = false;
    let locked = false;
    let prunable = false;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        path = line.slice("worktree ".length);
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length);
        branch = ref.startsWith("refs/heads/")
          ? ref.slice("refs/heads/".length)
          : ref;
        detached = false;
      } else if (line === "detached") {
        detached = true;
        branch = undefined;
      } else if (line === "bare") {
        bare = true;
      } else if (line.startsWith("locked")) {
        locked = true;
      } else if (line.startsWith("prunable")) {
        prunable = true;
      }
      // Unrecognised attribute lines are ignored (defensive parse).
    }

    if (!path) continue;
    entries.push({ path, head, branch, detached, bare, locked, prunable });
  }

  return entries;
}

/**
 * Candidate set for matching: drop bare and prunable entries.
 * On-disk liveness is enforced by {@link resolveWorktree} when a pathExists
 * predicate is supplied (sverklo-c66.3).
 */
export function eligibleWorktrees(entries: WorktreeEntry[]): WorktreeEntry[] {
  return entries.filter((e) => !e.bare && !e.prunable);
}

export function parseSelector(
  raw: string,
  isRegisteredName: (s: string) => boolean,
): ParseSelectorResult {
  if (raw === "") {
    return { kind: "error", reason: "empty", raw };
  }
  if (isRegisteredName(raw)) {
    return { kind: "bare", repo: raw };
  }
  const at = raw.indexOf("@");
  if (at < 0) {
    // Not a registered name and no @ — treat as bare repo token for the
    // caller to resolve against the registry (wiring bead). Here we only
    // classify grammar; unknown bare names are still "bare".
    return { kind: "bare", repo: raw };
  }
  if (at === 0) {
    if (raw === "@") {
      return { kind: "error", reason: "dangling_at", raw };
    }
    return { kind: "error", reason: "leading_at", raw };
  }
  const repo = raw.slice(0, at);
  const selector = raw.slice(at + 1);
  // at > 0 ⇒ repo is non-empty; only the right-hand side can be empty.
  if (selector.length === 0) {
    return { kind: "error", reason: "empty_selector", raw };
  }
  return { kind: "worktree", repo, selector };
}

function isPathTraversalSelector(selector: string): boolean {
  if (selector.includes("\0")) return true;
  if (selector.startsWith("/") || /^[A-Za-z]:[\\/]/.test(selector)) return true;
  if (selector === ".." || selector.startsWith("../") || selector.includes("/../")) {
    return true;
  }
  if (selector.includes("\\..\\") || selector.startsWith("..\\")) return true;
  return false;
}

export function resolveWorktree(
  entries: WorktreeEntry[],
  selector: string,
  opts: { pathExists?: (path: string) => boolean } = {},
): ResolveWorktreeResult {
  if (isPathTraversalSelector(selector)) {
    return {
      kind: "invalid_selector",
      selector,
      reason: "path_traversal_refused",
    };
  }

  const pathExists = opts.pathExists;
  const eligible = eligibleWorktrees(entries);
  const matches = eligible.filter(
    (e) => e.branch === selector || basename(e.path) === selector,
  );

  if (matches.length === 0) {
    return { kind: "not_found", selector, candidates: eligible };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", selector, matches };
  }

  const entry = matches[0];
  let path: string;
  try {
    path = realpathSync.native(entry.path);
  } catch {
    path = entry.path;
  }
  // Optional liveness check — callers that care about deleted directories
  // (session init / pool) pass pathExists. Unit tests with synthetic paths omit it.
  if (pathExists && !pathExists(path) && !pathExists(entry.path)) {
    return {
      kind: "not_found",
      selector,
      candidates: eligible.filter(
        (e) => pathExists(e.path),
      ),
    };
  }
  return { kind: "resolved", entry, path };
}

function classifyGitFailure(
  result: SpawnSyncReturns<string>,
): ListWorktreesResult {
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { kind: "error", reason: "git_not_found" };
    }
  }
  if (result.signal) {
    return {
      kind: "error",
      reason: "timeout",
      detail: `signal ${result.signal}`,
    };
  }
  const stderr = (result.stderr ?? "").trim();
  if (/not a git repository/i.test(stderr)) {
    return {
      kind: "error",
      reason: "not_a_git_repository",
      detail: stderr.slice(-500),
    };
  }
  return {
    kind: "error",
    reason: "git_failed",
    detail: stderr.slice(-500) || `exit ${result.status}`,
  };
}

export interface ListWorktreesDeps {
  spawnSync: typeof spawnSync;
  now?: () => number;
  /**
   * Session initialization / HTTP `?repo=` must bypass the 2s cache so a
   * just-removed worktree cannot resolve from a stale hit (sverklo-c66.3).
   */
  bypassCache?: boolean;
}

export function listWorktrees(
  repoRoot: string,
  deps: Partial<ListWorktreesDeps> = {},
): ListWorktreesResult {
  const spawn = deps.spawnSync ?? spawnSync;
  let cacheKey: string;
  try {
    cacheKey = realpathSync.native(repoRoot);
  } catch {
    cacheKey = repoRoot;
  }

  const now = deps.now ?? Date.now;
  const nowMs = now();
  pruneExpiredCache(nowMs);
  if (!deps.bypassCache) {
    const cached = listCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.result;
    }
  }

  const result = spawn("git", ["worktree", "list", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });

  let parsed: ListWorktreesResult;
  if (result.status !== 0 || result.error) {
    parsed = classifyGitFailure(result);
  } else {
    parsed = {
      kind: "ok",
      entries: parseWorktreePorcelain(result.stdout ?? ""),
    };
  }

  listCache.set(cacheKey, { expiresAt: nowMs + CACHE_TTL_MS, result: parsed });
  return parsed;
}

/** Reject new registry names that would collide with `repo@worktree` grammar. */
export function assertRegisterNameAllowed(name: string): void {
  if (name.includes("@")) {
    throw new Error(
      `Registry name "${name}" must not contain '@'. ` +
        `Use the repo@worktree selector grammar to address a git worktree ` +
        `(e.g. myrepo@feature-branch), not an '@' inside the registered name.`,
    );
  }
}

/** Whether a path git reported is still present on disk (observability helper). */
export function worktreePathExists(path: string): boolean {
  return existsSync(path);
}
