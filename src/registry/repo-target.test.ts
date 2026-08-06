import { describe, it, expect } from "vitest";
import {
  formatRepoSelector,
  requireRepoTarget,
  resolveRepoSelector,
  WorktreeGoneError,
  type ResolveRepoDeps,
} from "./repo-target.js";
import type { RegistryEntry } from "./registry.js";
import type { ListWorktreesResult, WorktreeEntry } from "./worktree.js";

function entry(name: string, path: string): RegistryEntry {
  return { name, path, lastIndexed: new Date(0).toISOString() };
}

function wt(
  path: string,
  opts: Partial<WorktreeEntry> = {},
): WorktreeEntry {
  return {
    path,
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    ...opts,
  };
}

function deps(opts: {
  repos: Record<string, RegistryEntry>;
  list?: ListWorktreesResult;
  canon?: (p: string) => string;
}): ResolveRepoDeps {
  return {
    getRegistry: () => opts.repos,
    listWorktrees: () =>
      opts.list ?? { kind: "ok", entries: [wt("/fixture/main", { branch: "main" })] },
    canonicalPath: opts.canon ?? ((p) => p),
  };
}

describe("resolveRepoSelector", () => {
  const fixtureRepos = {
    fixture: entry("fixture", "/fixture/main"),
    nongit: entry("nongit", "/nongit"),
  };

  it("resolves a bare registered name", () => {
    const result = resolveRepoSelector(
      "fixture",
      deps({ repos: fixtureRepos }),
    );
    expect(result).toEqual({
      kind: "ok",
      target: { repo: "fixture", path: "/fixture/main" },
    });
  });

  it("rejects an unknown bare name with the shared message", () => {
    const result = resolveRepoSelector(
      "missing",
      deps({ repos: fixtureRepos }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain('Unknown repository "missing"');
      expect(result.message).toContain("fixture");
    }
  });

  it("rejects empty worktree selector (dangling @)", () => {
    const result = resolveRepoSelector(
      "fixture@",
      deps({ repos: fixtureRepos }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("Worktree selector is empty");
      expect(result.message).toContain("fixture@");
    }
  });

  it("rejects leading @ (empty repo)", () => {
    const result = resolveRepoSelector(
      "@pr-1",
      deps({ repos: fixtureRepos }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("Repository name is empty");
    }
  });

  it("validates repository before worktree for missing@pr-1", () => {
    const result = resolveRepoSelector(
      "missing@pr-1",
      deps({ repos: fixtureRepos }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain('Unknown repository "missing"');
      expect(result.message).not.toContain("Unknown worktree");
    }
  });

  it("rejects unknown worktree and lists eligible candidates", () => {
    const entries = [
      wt("/fixture/main", { branch: "main" }),
      wt("/fixture/pr-1", { branch: "pr-1" }),
      wt("/fixture/detached", { detached: true }),
    ];
    const result = resolveRepoSelector(
      "fixture@nope",
      deps({
        repos: fixtureRepos,
        list: { kind: "ok", entries },
      }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain('Unknown worktree "nope"');
      expect(result.message).toContain("main");
      expect(result.message).toContain("pr-1");
      expect(result.message).toContain(
        "Detached worktrees are addressable by directory basename",
      );
    }
  });

  it("rejects ambiguous worktree matches with candidate paths", () => {
    const entries = [
      wt("/fixture/branch-is-foo", { branch: "foo" }),
      wt("/fixture/foo", { branch: "other-branch" }),
    ];
    const result = resolveRepoSelector(
      "fixture@foo",
      deps({
        repos: fixtureRepos,
        list: { kind: "ok", entries },
      }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain('Ambiguous worktree "foo"');
      expect(result.message).toContain("/fixture/branch-is-foo");
      expect(result.message).toContain("/fixture/foo");
    }
  });

  it("rejects worktree on a non-git registered path", () => {
    const result = resolveRepoSelector(
      "nongit@anything",
      deps({
        repos: fixtureRepos,
        list: { kind: "error", reason: "not_a_git_repository" },
      }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("not a git repository");
      expect(result.message).toContain("nongit");
    }
  });

  it("still resolves bare nongit without calling git failure path", () => {
    const result = resolveRepoSelector(
      "nongit",
      deps({
        repos: fixtureRepos,
        list: { kind: "error", reason: "not_a_git_repository" },
      }),
    );
    expect(result).toEqual({
      kind: "ok",
      target: { repo: "nongit", path: "/nongit" },
    });
  });

  it("resolves repo@branch to the worktree path", () => {
    const entries = [
      wt("/fixture/main", { branch: "main" }),
      wt("/fixture/pr-1", { branch: "pr-1" }),
    ];
    const result = resolveRepoSelector(
      "fixture@pr-1",
      deps({
        repos: fixtureRepos,
        list: { kind: "ok", entries },
        canon: (p) => `canon:${p}`,
      }),
    );
    expect(result).toEqual({
      kind: "ok",
      target: {
        repo: "fixture",
        worktree: "pr-1",
        path: "canon:/fixture/pr-1",
      },
    });
  });

  it("gives bare and main-branch selectors the same canonical path", () => {
    const entries = [wt("/fixture/main", { branch: "main" })];
    const d = deps({
      repos: fixtureRepos,
      list: { kind: "ok", entries },
      canon: (p) => p,
    });
    const bare = resolveRepoSelector("fixture", d);
    const main = resolveRepoSelector("fixture@main", d);
    expect(bare.kind).toBe("ok");
    expect(main.kind).toBe("ok");
    if (bare.kind === "ok" && main.kind === "ok") {
      expect(bare.target.path).toBe(main.target.path);
      expect(main.target.worktree).toBe("main");
      expect(bare.target.worktree).toBeUndefined();
    }
  });
});

describe("formatRepoSelector / requireRepoTarget", () => {
  it("formats worktree-bound targets for prompts", () => {
    expect(
      formatRepoSelector({
        repo: "fixture",
        worktree: "pr-1",
        path: "/fixture/pr-1",
      }),
    ).toBe("fixture@pr-1");
    expect(
      formatRepoSelector({ repo: "fixture", path: "/fixture/main" }),
    ).toBe("fixture");
  });

  it("requireRepoTarget throws shared messages", () => {
    expect(() =>
      requireRepoTarget("missing", deps({ repos: {} })),
    ).toThrow(/Unknown repository "missing"/);
    expect(requireRepoTarget(undefined, deps({ repos: {} }))).toBeUndefined();
  });
});

describe("WorktreeGoneError privacy (sverklo-hvd / c66.3)", () => {
  it("keeps absolute path off the message while exposing pathKey", () => {
    const abs = "/home/private/customer/worktrees/pr-1";
    const err = new WorktreeGoneError("fixture@pr-1", abs);
    expect(err.message).toContain("fixture@pr-1");
    expect(err.message).toContain(err.pathKey);
    expect(err.message).not.toContain(abs);
    expect(err.message).not.toContain("/home/private");
    expect(err.path).toBe(abs);
    expect(err.pathKey).toMatch(/^path:[0-9a-f]{12}$/);
  });
});
