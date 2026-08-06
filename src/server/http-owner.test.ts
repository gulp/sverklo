import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpRequestError, parseDefaultRepo } from "./http-owner.js";
import type { ResolveRepoResult } from "../registry/repo-target.js";
import type { RegistryEntry } from "../registry/registry.js";
import type { ListWorktreesResult, WorktreeEntry } from "../registry/worktree.js";
import { resolveRepoSelector } from "../registry/repo-target.js";

function entry(name: string, path: string): RegistryEntry {
  return { name, path, lastIndexed: new Date(0).toISOString() };
}

function wt(path: string, opts: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return {
    path,
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    ...opts,
  };
}

const fixtureRepos: Record<string, RegistryEntry> = {
  fixture: entry("fixture", "/fixture/main"),
  nongit: entry("nongit", "/nongit"),
};

function resolveWith(
  list: ListWorktreesResult,
): (raw: string) => ResolveRepoResult {
  return (raw) =>
    resolveRepoSelector(raw, {
      getRegistry: () => fixtureRepos,
      listWorktrees: () => list,
      canonicalPath: (p) => p,
    });
}

const worktreesOk: ListWorktreesResult = {
  kind: "ok",
  entries: [
    wt("/fixture/main", { branch: "main" }),
    wt("/fixture/pr-1", { branch: "pr-1" }),
    wt("/fixture/branch-is-foo", { branch: "foo" }),
    wt("/fixture/foo", { branch: "other-branch" }),
    wt("/fixture/detached", { detached: true }),
  ],
};

describe("parseDefaultRepo rejection table", () => {
  const initializeUrl = (query: string) =>
    new URL(`http://127.0.0.1:8713/mcp${query}`);

  function expectReject(query: string, messagePart: string): void {
    expect(() =>
      parseDefaultRepo(initializeUrl(query), {
        resolve: resolveWith(worktreesOk),
      }),
    ).toThrow(HttpRequestError);
    try {
      parseDefaultRepo(initializeUrl(query), {
        resolve: resolveWith(worktreesOk),
      });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpRequestError);
      const httpErr = err as HttpRequestError;
      expect(httpErr.status).toBe(400);
      expect(httpErr.code).toBe(-32602);
      expect(httpErr.message).toContain(messagePart);
    }
  }

  it("rejects duplicate repo params (regression)", () => {
    expectReject(
      "?repo=x&repo=y",
      'must contain at most one "repo" parameter',
    );
  });

  it("rejects empty repo param (regression)", () => {
    expectReject("?repo=", "must not be empty");
  });

  it("rejects unknown repository (regression)", () => {
    expectReject("?repo=missing", 'Unknown repository "missing"');
  });

  it("rejects empty worktree selector", () => {
    expectReject("?repo=fixture@", "Worktree selector is empty");
  });

  it("rejects empty repo before @", () => {
    expectReject("?repo=@pr-1", "Repository name is empty");
  });

  it("rejects missing@pr-1 as unknown repository (repo first)", () => {
    expectReject("?repo=missing@pr-1", 'Unknown repository "missing"');
  });

  it("rejects unknown worktree and lists candidates", () => {
    expectReject("?repo=fixture@nope", 'Unknown worktree "nope"');
    expectReject(
      "?repo=fixture@nope",
      "Detached worktrees are addressable by directory basename",
    );
  });

  it("rejects ambiguous worktree with candidate paths", () => {
    expectReject("?repo=fixture@foo", 'Ambiguous worktree "foo"');
    expectReject("?repo=fixture@foo", "/fixture/branch-is-foo");
  });

  it("rejects worktree on non-git path but allows bare nongit", () => {
    expect(() =>
      parseDefaultRepo(initializeUrl("?repo=nongit@anything"), {
        resolve: resolveWith({
          kind: "error",
          reason: "not_a_git_repository",
        }),
      }),
    ).toThrow(/not a git repository/);

    const bare = parseDefaultRepo(initializeUrl("?repo=nongit"), {
      resolve: resolveWith({
        kind: "error",
        reason: "not_a_git_repository",
      }),
    });
    expect(bare).toEqual({ repo: "nongit", path: "/nongit" });
  });

  it("resolves bare and main-branch to the same path", () => {
    const bare = parseDefaultRepo(initializeUrl("?repo=fixture"), {
      resolve: resolveWith(worktreesOk),
    });
    const main = parseDefaultRepo(initializeUrl("?repo=fixture@main"), {
      resolve: resolveWith(worktreesOk),
    });
    expect(bare?.path).toBe(main?.path);
    expect(main?.worktree).toBe("main");
  });

  it("resolves a distinct worktree path for fixture@pr-1", () => {
    const target = parseDefaultRepo(initializeUrl("?repo=fixture@pr-1"), {
      resolve: resolveWith(worktreesOk),
    });
    expect(target).toEqual({
      repo: "fixture",
      worktree: "pr-1",
      path: "/fixture/pr-1",
    });
  });

  it("returns undefined when repo is omitted", () => {
    expect(
      parseDefaultRepo(initializeUrl(""), {
        resolve: resolveWith(worktreesOk),
      }),
    ).toBeUndefined();
  });
});

describe("parseDefaultRepo worktree kill switch (sverklo-c66.4)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects ?repo=fixture@pr-1 when SVERKLO_DISABLE_WORKTREE_SELECTOR=1", () => {
    vi.stubEnv("SVERKLO_DISABLE_WORKTREE_SELECTOR", "1");
    const url = new URL("http://127.0.0.1:8713/mcp?repo=fixture@pr-1");
    expect(() =>
      parseDefaultRepo(url, {
        resolveDeps: {
          getRegistry: () => fixtureRepos,
          listWorktrees: () => {
            throw new Error("git must not run");
          },
          canonicalPath: (p) => p,
        },
      }),
    ).toThrow(/SVERKLO_DISABLE_WORKTREE_SELECTOR/);
  });
});
