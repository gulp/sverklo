import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve("scripts/probe-global-http.mjs");

describe("global HTTP probe script", () => {
  it("documents its environment contract", () => {
    const result = spawnSync(process.execPath, [script, "--help"], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("SVERKLO_HTTP_URL");
    expect(result.stdout).toContain("SVERKLO_PROBE_REPO");
    expect(result.stdout).toContain("SVERKLO_PROBE_SYMBOL");
    expect(result.stdout).toContain("SVERKLO_PROBE_SECOND_REPO");
    expect(result.stdout).toContain("SVERKLO_PROBE_SECOND_SYMBOL");
    expect(result.stdout).toContain("SVERKLO_PROBE_WORKTREE");
    expect(result.stdout).toContain("SVERKLO_PROBE_WORKTREE_SYMBOL");
  });

  it("rejects incomplete worktree probe before connecting", () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        SVERKLO_PROBE_SYMBOL: "primarySymbol",
        SVERKLO_PROBE_WORKTREE: "fixture@pr-1",
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "SVERKLO_PROBE_WORKTREE_SYMBOL is required when SVERKLO_PROBE_WORKTREE is set",
    );
  });

  it("rejects an incomplete cross-repository probe before connecting", () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        SVERKLO_PROBE_SYMBOL: "primarySymbol",
        SVERKLO_PROBE_SECOND_REPO: "second",
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "SVERKLO_PROBE_SECOND_SYMBOL is required when SVERKLO_PROBE_SECOND_REPO is set",
    );
  });

  it("rejects blank optional inputs before connecting", () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        SVERKLO_PROBE_SYMBOL: "primarySymbol",
        SVERKLO_PROBE_SECOND_REPO: " ",
        SVERKLO_PROBE_SECOND_SYMBOL: "secondSymbol",
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "SVERKLO_PROBE_SECOND_REPO is required",
    );
  });

  it("prints the original connection failure", () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        SVERKLO_HTTP_URL: "http://127.0.0.1:65534/mcp",
        SVERKLO_PROBE_REPO: "primary",
        SVERKLO_PROBE_SYMBOL: "primarySymbol",
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Probe failed during "connect client A"');
    expect(result.stderr).toContain("ECONNREFUSED");
  });
});
