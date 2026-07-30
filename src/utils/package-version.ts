import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function readSverkloPackageVersion(moduleUrl: string): string {
  const here = dirname(fileURLToPath(moduleUrl));
  for (const relativePath of ["..", "../..", "../../.."]) {
    try {
      const packageJson = JSON.parse(
        readFileSync(join(here, relativePath, "package.json"), "utf8"),
      ) as { name?: unknown; version?: unknown };
      if (
        packageJson.name === "sverklo" &&
        typeof packageJson.version === "string" &&
        packageJson.version.length > 0
      ) {
        return packageJson.version;
      }
    } catch {
      // Packaged layouts place this module at different depths.
    }
  }
  return "0.0.0";
}
