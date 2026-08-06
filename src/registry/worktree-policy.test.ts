import { describe, expect, it, vi, afterEach } from "vitest";
import {
  WORKTREE_SELECTOR_DISABLE_ENV,
  formatPathDiagKey,
  isWorktreeSelectorDisabled,
  redactAbsolutePathsForLog,
  resolveRepoSelectorWithPolicy,
  worktreeSelectorDisabledMessage,
} from "./worktree-policy.js";
import * as logger from "../utils/logger.js";

describe("worktree-policy kill switch (sverklo-c66.4)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is off by default", () => {
    expect(isWorktreeSelectorDisabled({})).toBe(false);
  });

  it("rejects repo@worktree when disabled, naming the env var", () => {
    const env = { [WORKTREE_SELECTOR_DISABLE_ENV]: "1" };
    const msg = worktreeSelectorDisabledMessage(
      "fixture@pr-1",
      () => false,
      env,
    );
    expect(msg).toContain(WORKTREE_SELECTOR_DISABLE_ENV);
    expect(msg).toMatch(/disabled/i);
  });

  it("allows bare selectors and whole registered names containing @", () => {
    const env = { [WORKTREE_SELECTOR_DISABLE_ENV]: "1" };
    expect(worktreeSelectorDisabledMessage("fixture", () => true, env)).toBeNull();
    expect(
      worktreeSelectorDisabledMessage("foo@bar", (n) => n === "foo@bar", env),
    ).toBeNull();
  });

  it("resolveRepoSelectorWithPolicy short-circuits without calling git", () => {
    const env = { [WORKTREE_SELECTOR_DISABLE_ENV]: "1" };
    const listWorktrees = vi.fn(() => {
      throw new Error("git must not be spawned");
    });
    const result = resolveRepoSelectorWithPolicy(
      "fixture@pr-1",
      {
        getRegistry: () => ({
          fixture: {
            name: "fixture",
            path: "/fixture/main",
            lastIndexed: "",
          },
        }),
        listWorktrees: listWorktrees as never,
      },
      env,
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain(WORKTREE_SELECTOR_DISABLE_ENV);
    }
    expect(listWorktrees).not.toHaveBeenCalled();
  });
});

describe("path diagnostic redaction (sverklo-hvd)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("formatPathDiagKey is deterministic and omits the absolute path", () => {
    const path = "/home/private/customer/repo/pr-1";
    const a = formatPathDiagKey(path);
    const b = formatPathDiagKey(path);
    expect(a).toBe(b);
    expect(a).toMatch(/^path:[0-9a-f]{12}$/);
    expect(a).not.toContain("home");
    expect(a).not.toContain("private");
    expect(a).not.toContain(path);
    expect(formatPathDiagKey("/other/path")).not.toBe(a);
  });

  it("redactAbsolutePathsForLog strips home and bare absolute paths", () => {
    const redacted = redactAbsolutePathsForLog(
      "Candidates: /home/gulp/secret/pr-1 (/tmp/also/secret), /fixture/main",
    );
    expect(redacted).not.toContain("/home/gulp");
    expect(redacted).not.toContain("/tmp/also");
    expect(redacted).not.toContain("/fixture/main");
    expect(redacted).toMatch(/path:[0-9a-f]{12}/);
  });

  it("resolve success log uses path_key and never the absolute path", () => {
    const lines: string[] = [];
    vi.spyOn(logger, "log").mockImplementation((msg: string) => {
      lines.push(msg);
    });
    const privatePath = "/home/private/customer/worktrees/pr-1";
    const result = resolveRepoSelectorWithPolicy("fixture@pr-1", {
      getRegistry: () => ({
        fixture: {
          name: "fixture",
          path: "/home/private/customer/main",
          lastIndexed: "",
        },
      }),
      listWorktrees: () => ({
        kind: "ok",
        entries: [
          {
            path: "/home/private/customer/main",
            branch: "main",
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
          },
          {
            path: privatePath,
            branch: "pr-1",
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
          },
        ],
      }),
      pathExists: () => true,
      canonicalPath: (p) => p,
    });
    expect(result.kind).toBe("ok");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`path_key=${formatPathDiagKey(privatePath)}`);
    expect(lines[0]).not.toContain(privatePath);
    expect(lines[0]).not.toContain("/home/private");
    expect(lines[0]).not.toMatch(/\bpath=\//);
  });
});
