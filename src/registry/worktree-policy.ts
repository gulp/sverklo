/**
 * Worktree selector policy helpers (sverklo-c66.4 / sverklo-hvd).
 *
 * Kill switch and observed resolution logging live here so HTTP/MCP share one
 * gate without forking the grammar in `repo-target.ts`. Diagnostic logs never
 * emit absolute filesystem paths — only stable hashed path keys.
 */

import { createHash } from "node:crypto";
import { getRegistry } from "./registry.js";
import {
  formatRepoSelector,
  resolveRepoSelector,
  type RepoTarget,
  type ResolveRepoDeps,
  type ResolveRepoResult,
} from "./repo-target.js";
import { log, logError } from "../utils/logger.js";

export const WORKTREE_SELECTOR_DISABLE_ENV = "SVERKLO_DISABLE_WORKTREE_SELECTOR";

/**
 * Stable diagnostic key for a filesystem path (never the absolute path).
 * Matches the request-trace redaction shape (`path:<12 hex>`).
 */
export function formatPathDiagKey(path: string): string {
  return `path:${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
}

/** Replace absolute POSIX/Windows paths in a log fragment with hashed keys. */
export function redactAbsolutePathsForLog(text: string): string {
  return text
    .replace(/\/(?:home|Users|tmp|var|private)\/[^\s,"')\]]+/g, (m) =>
      formatPathDiagKey(m),
    )
    .replace(/(?:^|[\s=,(])(\/(?!\/)[^\s,"')\]]+)/g, (full, path: string) => {
      const prefix = full.slice(0, full.length - path.length);
      return `${prefix}${formatPathDiagKey(path)}`;
    })
    .replace(/[A-Za-z]:\\[^\s,"')\]]+/g, (m) => formatPathDiagKey(m));
}

export function isWorktreeSelectorDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[WORKTREE_SELECTOR_DISABLE_ENV] === "1";
}

/**
 * When the kill switch is on, reject `repo@worktree` unless `raw` is itself a
 * registered repository name (whole-name exception). Returns an error message
 * or null when allowed.
 */
export function worktreeSelectorDisabledMessage(
  raw: string,
  isRegistered: (name: string) => boolean = (n) =>
    Object.prototype.hasOwnProperty.call(getRegistry(), n),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!isWorktreeSelectorDisabled(env)) return null;
  if (!raw.includes("@")) return null;
  if (isRegistered(raw)) return null;
  return (
    `Worktree selectors are disabled (${WORKTREE_SELECTOR_DISABLE_ENV}=1). ` +
    `Use a bare registered repository name.`
  );
}

export function resolveRepoSelectorWithPolicy(
  raw: string,
  deps: ResolveRepoDeps = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolveRepoResult {
  const getRepos = deps.getRegistry ?? getRegistry;
  const repos = getRepos();
  const isRegistered = (s: string) =>
    Object.prototype.hasOwnProperty.call(repos, s);

  const disabled = worktreeSelectorDisabledMessage(raw, isRegistered, env);
  if (disabled) {
    logError(
      `[repo] resolve failed selector=${JSON.stringify(raw)} reason=kill_switch`,
    );
    return { kind: "error", message: disabled };
  }

  const result = resolveRepoSelector(raw, deps);
  if (result.kind === "error") {
    logError(
      `[repo] resolve failed selector=${JSON.stringify(raw)} ` +
        `message=${redactAbsolutePathsForLog(result.message)}`,
    );
    return result;
  }

  log(
    `[repo] resolved selector=${JSON.stringify(raw)} ` +
      `repo=${result.target.repo} ` +
      `worktree=${result.target.worktree ?? "-"} ` +
      `path_key=${formatPathDiagKey(result.target.path)} ` +
      `form=${result.target.worktree ? "worktree" : "bare"}`,
  );
  return result;
}

export function requireRepoTargetWithPolicy(
  raw: string | undefined,
  deps: ResolveRepoDeps = {},
  env: NodeJS.ProcessEnv = process.env,
): RepoTarget | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim().length === 0) {
    throw new Error("Repository selector must not be empty");
  }
  const result = resolveRepoSelectorWithPolicy(raw, deps, env);
  if (result.kind === "error") {
    throw new Error(result.message);
  }
  return result.target;
}

export { formatRepoSelector };
