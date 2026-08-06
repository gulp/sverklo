import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

describe("opt-in telemetry local retention", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "sverklo-telemetry-test-"));
    mkdirSync(join(tempDir, ".sverklo"), { recursive: true });
    writeFileSync(join(tempDir, ".sverklo", "telemetry.enabled"), "test\n");
    writeFileSync(join(tempDir, ".sverklo", "install-id"), "install-test\n");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempDir };
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("rotates the local event log before it can grow beyond its bound", async () => {
    const { MAX_TELEMETRY_LOG_BYTES, logPath, track } = await import("./index.js");
    writeFileSync(logPath, Buffer.alloc(MAX_TELEMETRY_LOG_BYTES, "x"));

    await track("search", { tool: "search", outcome: "ok", duration_ms: 3 });

    expect(statSync(logPath).size).toBeLessThanOrEqual(MAX_TELEMETRY_LOG_BYTES);
    expect(readFileSync(logPath, "utf8")).toContain('"event":"search"');
  });
});
