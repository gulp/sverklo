import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readSverkloPackageVersion } from "./package-version.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(
      (path) => rm(path, { recursive: true, force: true }),
    ),
  );
});

async function temporaryModulePath(): Promise<{
  root: string;
  moduleUrl: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "sverklo-version-"));
  temporaryDirectories.push(root);
  const modulePath = join(root, "dist/src/server/mcp-server.js");
  await mkdir(join(root, "dist/src/server"), { recursive: true });
  return { root, moduleUrl: pathToFileURL(modulePath).href };
}

describe("readSverkloPackageVersion", () => {
  it("finds the Sverklo package once across supported module depths", async () => {
    const { root, moduleUrl } = await temporaryModulePath();
    await writeFile(
      join(root, "dist/src/package.json"),
      JSON.stringify({ name: "not-sverklo", version: "9.9.9" }),
    );
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "sverklo", version: "1.2.3" }),
    );

    expect(readSverkloPackageVersion(moduleUrl)).toBe("1.2.3");
  });

  it("ignores malformed candidates and returns an explicit fallback", async () => {
    const { root, moduleUrl } = await temporaryModulePath();
    await writeFile(join(root, "dist/src/package.json"), "{");

    expect(readSverkloPackageVersion(moduleUrl)).toBe("0.0.0");
  });
});
