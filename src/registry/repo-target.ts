/**
 * Resolve a user-facing repo selector (`name` or `name@worktree`) into a
 * path-keyed RepoTarget. Shared by HTTP init (`?repo=`) and MCP tool args so
 * the two surfaces cannot diverge (bead sverklo-c66.2 / c66.3).
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { getRegistry, type RegistryEntry } from "./registry.js";
import {
  listWorktrees,
  parseSelector,
  resolveWorktree,
  type ListWorktreesResult,
  type WorktreeEntry,
} from "./worktree.js";

export interface RepoTarget {
  /** Registered registry name. */
  repo: string;
  /** Worktree selector when the caller used `repo@worktree`. */
  worktree?: string;
  /** Canonical filesystem path — what the indexer pool keys on. */
  path: string;
}

export type ResolveRepoResult =
  | { kind: "ok"; target: RepoTarget }
  | { kind: "error"; message: string };

export interface ResolveRepoDeps {
  getRegistry?: () => Record<string, RegistryEntry>;
  listWorktrees?: (
    repoRoot: string,
    opts?: { bypassCache?: boolean },
  ) => ListWorktreesResult;
  canonicalPath?: (path: string) => string;
  pathExists?: (path: string) => boolean;
  /**
   * Bypass the 2s worktree enumeration cache. HTTP session initialization
   * always passes true so a removed worktree cannot resolve from a stale hit.
   */
  bypassCache?: boolean;
}

/** Sticky runtime failure when a previously resolved worktree path vanishes. */
export class WorktreeGoneError extends Error {
  readonly code = "WORKTREE_GONE" as const;
  readonly selector: string;
  /** Absolute path retained for operators; never interpolated into message. */
  readonly path: string;
  readonly pathKey: string;

  constructor(selector: string, path: string) {
    const pathKey = `path:${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
    super(
      `Worktree "${selector}" is no longer available (${pathKey}). ` +
        `Requests will not fall back to the parent repository index.`,
    );
    this.name = "WorktreeGoneError";
    this.selector = selector;
    this.path = path;
    this.pathKey = pathKey;
  }
}

function defaultCanonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function registeredList(repos: Record<string, RegistryEntry>): string {
  return Object.keys(repos).join(", ") || "(none)";
}

function unknownRepositoryMessage(
  name: string,
  repos: Record<string, RegistryEntry>,
): string {
  return (
    `Unknown repository "${name}". Registered repositories: ` +
    registeredList(repos)
  );
}

function formatWorktreeCandidates(entries: WorktreeEntry[]): string {
  if (entries.length === 0) return "(none)";
  return entries
    .map((e) => {
      const label = e.branch ?? basename(e.path);
      return `${label} (${e.path})`;
    })
    .join(", ");
}

/** Format a target for agent-facing prompts (`repo` or `repo@worktree`). */
export function formatRepoSelector(target: RepoTarget): string {
  return target.worktree ? `${target.repo}@${target.worktree}` : target.repo;
}

/**
 * Resolve a selector string against the registry (and git worktrees when
 * `repo@worktree` is used). Never falls back to the parent path on worktree
 * failure — callers must surface the error.
 */
export function resolveRepoSelector(
  raw: string,
  deps: ResolveRepoDeps = {},
): ResolveRepoResult {
  const getRepos = deps.getRegistry ?? getRegistry;
  const bypassCache = deps.bypassCache === true;
  const pathExists = deps.pathExists;
  const list =
    deps.listWorktrees ??
    ((root: string, opts?: { bypassCache?: boolean }) =>
      listWorktrees(root, { bypassCache: opts?.bypassCache ?? bypassCache }));
  const canon = deps.canonicalPath ?? defaultCanonicalPath;

  const repos = getRepos();
  const isRegistered = (s: string) =>
    Object.prototype.hasOwnProperty.call(repos, s);

  const parsed = parseSelector(raw, isRegistered);
  if (parsed.kind === "error") {
    switch (parsed.reason) {
      case "empty":
        return {
          kind: "error",
          message: "Repository selector must not be empty",
        };
      case "empty_selector":
        return {
          kind: "error",
          message:
            `Worktree selector is empty in "${raw}". ` +
            `Use repo@worktree (for example fixture@pr-1).`,
        };
      case "leading_at":
        return {
          kind: "error",
          message:
            `Repository name is empty in "${raw}". ` +
            `Use repo@worktree (for example fixture@pr-1).`,
        };
      case "dangling_at":
        return {
          kind: "error",
          message:
            `Invalid selector "${raw}". ` +
            `Use a registered repository name or repo@worktree.`,
        };
    }
  }

  const entry = repos[parsed.repo];
  if (!entry) {
    return {
      kind: "error",
      message: unknownRepositoryMessage(parsed.repo, repos),
    };
  }

  if (parsed.kind === "bare") {
    return {
      kind: "ok",
      target: {
        repo: parsed.repo,
        path: canon(entry.path),
      },
    };
  }

  // Worktree form — validate git enumeration before matching.
  const listed = list(entry.path, { bypassCache });
  if (listed.kind === "error") {
    if (listed.reason === "not_a_git_repository") {
      return {
        kind: "error",
        message:
          `Repository "${parsed.repo}" at ${entry.path} is not a git repository; ` +
          `cannot resolve worktree selector "${parsed.selector}".`,
      };
    }
    if (listed.reason === "git_not_found") {
      return {
        kind: "error",
        message:
          `git executable not found; cannot resolve worktree selector ` +
          `"${parsed.repo}@${parsed.selector}".`,
      };
    }
    return {
      kind: "error",
      message:
        `Failed to list worktrees for "${parsed.repo}": ` +
        (listed.detail || listed.reason),
    };
  }

  const resolved = resolveWorktree(listed.entries, parsed.selector, {
    pathExists,
  });
  if (resolved.kind === "not_found") {
    return {
      kind: "error",
      message:
        `Unknown worktree "${parsed.selector}" for repository "${parsed.repo}". ` +
        `Eligible worktrees: ${formatWorktreeCandidates(resolved.candidates)}. ` +
        `Detached worktrees are addressable by directory basename.`,
    };
  }
  if (resolved.kind === "ambiguous") {
    return {
      kind: "error",
      message:
        `Ambiguous worktree "${parsed.selector}" for repository "${parsed.repo}". ` +
        `Candidates: ${resolved.matches.map((m) => m.path).join(", ")}.`,
    };
  }
  if (resolved.kind === "invalid_selector") {
    return {
      kind: "error",
      message:
        `Invalid worktree selector "${parsed.selector}" for repository ` +
        `"${parsed.repo}" (${resolved.reason}).`,
    };
  }

  return {
    kind: "ok",
    target: {
      repo: parsed.repo,
      worktree: parsed.selector,
      // resolveWorktree already realpaths when possible; re-canon via deps
      // keeps tests and alternate identity policies consistent with bare.
      path: canon(resolved.path),
    },
  };
}

/**
 * Resolve an optional selector for MCP/HTTP call sites.
 * - `undefined` / empty → undefined (caller uses session default / single-repo).
 * - otherwise → RepoTarget or throws Error with the shared message text.
 */
export function requireRepoTarget(
  raw: string | undefined,
  deps: ResolveRepoDeps = {},
): RepoTarget | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim().length === 0) {
    throw new Error("Repository selector must not be empty");
  }
  const result = resolveRepoSelector(raw, deps);
  if (result.kind === "error") {
    throw new Error(result.message);
  }
  return result.target;
}
