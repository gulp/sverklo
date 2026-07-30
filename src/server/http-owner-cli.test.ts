import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cli = resolve("bin/sverklo.ts");
const runCli = (...args: string[]) =>
  spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
    encoding: "utf8",
    timeout: 2_000,
  });

describe("native HTTP owner CLI", () => {
  it("documents the canonical serve invocation without --global", () => {
    const result = runCli("serve", "--help");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "sverklo serve --transport streamable-http --listen 127.0.0.1:8713",
    );
    expect(result.stdout).not.toContain("--global");
  });

  it("rejects the obsolete --global serve option", () => {
    const result = runCli("serve", "--global");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "Unknown option for sverklo serve: --global",
    );
  });

  it("keeps explicit transport validation actionable", () => {
    const result = runCli("serve", "--transport", "stdio");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "serve currently supports only --transport streamable-http",
    );
  });

  it.each(["--transport", "--listen"])(
    "rejects a missing %s value explicitly",
    (flag) => {
      const result = runCli("serve", flag);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`${flag} requires a value`);
    },
  );
});
