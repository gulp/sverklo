import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  assertRegisterNameAllowed,
  clearWorktreeListCache,
  eligibleWorktrees,
  listWorktrees,
  parseSelector,
  parseWorktreePorcelain,
  resolveWorktree,
} from "./worktree.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "__fixtures__", "worktree-list.porcelain");

describe("parseWorktreePorcelain", () => {
  it("parses the committed real-shape porcelain fixture", () => {
    const text = readFileSync(FIXTURE, "utf-8");
    const entries = parseWorktreePorcelain(text);
    expect(
      entries.map((e) => ({
        path: e.path,
        branch: e.branch,
        detached: e.detached,
        bare: e.bare,
        locked: e.locked,
        prunable: e.prunable,
      })),
    ).toEqual([
      {
        path: "/fixture/main",
        branch: "main",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/detached",
        branch: undefined,
        detached: true,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/feature-demo",
        branch: "feature/demo",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/locked",
        branch: "locked-branch",
        detached: false,
        bare: false,
        locked: true,
        prunable: false,
      },
      {
        path: "/fixture/prunable",
        branch: "prune-me",
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
      {
        path: "/fixture/feat-at",
        branch: "feat/x@2",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/branch-is-foo",
        branch: "foo",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/foo",
        branch: "other-branch",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/fixture/bare-repo",
        branch: undefined,
        detached: false,
        bare: true,
        locked: false,
        prunable: false,
      },
    ]);
  });

  it("drops bare and prunable from the eligible candidate set", () => {
    const entries = parseWorktreePorcelain(readFileSync(FIXTURE, "utf-8"));
    const eligible = eligibleWorktrees(entries);
    expect(eligible.some((e) => e.bare || e.prunable)).toBe(false);
    expect(eligible.some((e) => e.locked)).toBe(true);
  });

  it("ignores unrecognised attribute lines", () => {
    const entries = parseWorktreePorcelain(
      "worktree /x\nHEAD abc\nbranch refs/heads/x\nweird-attr yes\n\n",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].branch).toBe("x");
  });
});

describe("parseSelector", () => {
  const registered = new Set(["plain", "has@at"]);

  it("prefers a whole-string registered name containing @", () => {
    expect(parseSelector("has@at", (s) => registered.has(s))).toEqual({
      kind: "bare",
      repo: "has@at",
    });
  });

  it("splits on the first @ so branch names may contain @", () => {
    expect(parseSelector("myrepo@feat/x@2", (s) => registered.has(s))).toEqual({
      kind: "worktree",
      repo: "myrepo",
      selector: "feat/x@2",
    });
  });

  it("returns distinct error reasons for empty / dangling forms", () => {
    expect(parseSelector("", () => false)).toMatchObject({ reason: "empty" });
    expect(parseSelector("x@", () => false)).toMatchObject({
      reason: "empty_selector",
    });
    expect(parseSelector("@y", () => false)).toMatchObject({
      reason: "leading_at",
    });
    expect(parseSelector("@", () => false)).toMatchObject({
      reason: "dangling_at",
    });
  });
});

describe("resolveWorktree", () => {
  const entries = parseWorktreePorcelain(readFileSync(FIXTURE, "utf-8"));

  it("resolves a branch name containing @", () => {
    const result = resolveWorktree(entries, "feat/x@2");
    expect(result.kind).toBe("resolved");
    if (result.kind === "resolved") {
      expect(result.entry.path).toBe("/fixture/feat-at");
    }
  });

  it("resolves detached worktrees by basename only, not SHA", () => {
    expect(resolveWorktree(entries, "detached").kind).toBe("resolved");
    expect(
      resolveWorktree(entries, "673c69a79bd4343924a2ee71dba23855ad15ef4f").kind,
    ).toBe("not_found");
  });

  it("reports ambiguous when branch and basename both match different trees", () => {
    const result = resolveWorktree(entries, "foo");
    expect(result.kind).toBe("ambiguous");
    if (result.kind === "ambiguous") {
      expect(result.matches.map((m) => m.path).sort()).toEqual([
        "/fixture/branch-is-foo",
        "/fixture/foo",
      ]);
    }
  });

  it("refuses path-traversal and absolute selectors", () => {
    for (const sel of ["../", "../../etc", "/etc/passwd", "C:\\Windows"]) {
      expect(resolveWorktree(entries, sel).kind).toBe("invalid_selector");
    }
  });
});

describe("listWorktrees spawn + cache", () => {
  beforeEach(() => {
    clearWorktreeListCache();
  });

  it("module source must not use execSync", () => {
    const source = readFileSync(join(HERE, "worktree.ts"), "utf-8");
    expect(source).not.toMatch(/\bexecSync\b/);
  });

  it("calls spawnSync with argv array and timeout; caches within TTL", () => {
    const spy = vi.fn().mockReturnValue({
      status: 0,
      signal: null,
      output: ["", "", ""],
      pid: 1,
      stdout: "worktree /tmp/x\nbranch refs/heads/main\n\n",
      stderr: "",
      error: undefined,
    }) as unknown as typeof spawnSync;

    const root = mkdtempSync(join(tmpdir(), "sverklo-wt-cache-"));
    try {
      mkdirSync(join(root, ".git"));
      let now = 1_000;
      listWorktrees(root, { spawnSync: spy, now: () => now });
      expect(spy).toHaveBeenCalledWith(
        "git",
        ["worktree", "list", "--porcelain"],
        expect.objectContaining({ timeout: 5000, encoding: "utf-8" }),
      );
      listWorktrees(root, { spawnSync: spy, now: () => now });
      expect(spy).toHaveBeenCalledTimes(1);
      now = 1_000 + 2_001; // past TTL
      listWorktrees(root, { spawnSync: spy, now: () => now });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caches failures for the TTL as well", () => {
    const spy = vi.fn().mockReturnValue({
      status: 1,
      signal: null,
      output: ["", "", ""],
      pid: 1,
      stdout: "",
      stderr: "fatal: not a git repository",
      error: undefined,
    }) as unknown as typeof spawnSync;

    const root = mkdtempSync(join(tmpdir(), "sverklo-wt-fail-"));
    try {
      expect(listWorktrees(root, { spawnSync: spy })).toMatchObject({
        reason: "not_a_git_repository",
      });
      expect(listWorktrees(root, { spawnSync: spy })).toMatchObject({
        reason: "not_a_git_repository",
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("classifies ENOENT / timeout / git_failed distinctly", () => {
    const root = mkdtempSync(join(tmpdir(), "sverklo-wt-err-"));
    try {
      clearWorktreeListCache();
      expect(
        listWorktrees(root, {
          spawnSync: vi.fn().mockReturnValue({
            status: null,
            signal: null,
            output: [null, null, null],
            pid: 0,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("spawn git ENOENT"), {
              code: "ENOENT",
            }),
          }) as unknown as typeof spawnSync,
        }),
      ).toMatchObject({ reason: "git_not_found" });

      clearWorktreeListCache();
      expect(
        listWorktrees(root, {
          spawnSync: vi.fn().mockReturnValue({
            status: null,
            signal: "SIGTERM",
            output: [null, null, null],
            pid: 1,
            stdout: "",
            stderr: "",
            error: undefined,
          }) as unknown as typeof spawnSync,
        }),
      ).toMatchObject({ reason: "timeout" });

      clearWorktreeListCache();
      expect(
        listWorktrees(root, {
          spawnSync: vi.fn().mockReturnValue({
            status: 128,
            signal: null,
            output: ["", "", ""],
            pid: 1,
            stdout: "",
            stderr: "fatal: something else",
            error: undefined,
          }) as unknown as typeof spawnSync,
        }),
      ).toMatchObject({ reason: "git_failed" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("register name validation", () => {
  it("rejects a new name containing @", () => {
    expect(() => assertRegisterNameAllowed("has@at")).toThrow(/repo@worktree/);
  });

  it("allows names without @", () => {
    expect(() => assertRegisterNameAllowed("plain")).not.toThrow();
  });
});

describe("live git worktree integration", () => {
  let root: string;
  let otherRoot: string;

  beforeEach(() => {
    clearWorktreeListCache();
    root = mkdtempSync(join(tmpdir(), "sverklo-wt-live-"));
    otherRoot = mkdtempSync(join(tmpdir(), "sverklo-wt-other-"));
    for (const r of [root, otherRoot]) {
      spawnSync("git", ["init", "-b", "main"], { cwd: r, encoding: "utf-8" });
      spawnSync("git", ["config", "user.email", "t@example.com"], { cwd: r });
      spawnSync("git", ["config", "user.name", "t"], { cwd: r });
      writeFileSync(join(r, "README.md"), "x\n");
      spawnSync("git", ["add", "README.md"], { cwd: r });
      spawnSync("git", ["commit", "-m", "i"], { cwd: r });
    }
  });

  afterEach(() => {
    clearWorktreeListCache();
    for (const r of [root, otherRoot]) {
      try {
        rmSync(r, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("does not resolve a selector to a different repo's basename", () => {
    const listed = listWorktrees(root);
    expect(listed.kind).toBe("ok");
    if (listed.kind !== "ok") return;
    const result = resolveWorktree(listed.entries, basename(otherRoot));
    expect(result.kind).toBe("not_found");
  });

  it("refuses absolute selectors even when they name a real worktree", () => {
    const listed = listWorktrees(root);
    expect(listed.kind).toBe("ok");
    if (listed.kind !== "ok") return;
    const abs = listed.entries[0]?.path;
    expect(abs).toBeTruthy();
    expect(resolveWorktree(listed.entries, abs!).kind).toBe("invalid_selector");
  });
});
