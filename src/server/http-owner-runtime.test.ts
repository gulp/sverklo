import { describe, expect, it, vi } from "vitest";
import * as publicApi from "../index.js";
import { createGlobalRuntime } from "./mcp-server.js";
import { startGlobalHttpOwnerWithRuntime } from "./http-owner.js";

describe("global HTTP owner runtime seam", () => {
  it("starts around a supplied real runtime without exporting the seam publicly", async () => {
    const runtime = createGlobalRuntime();
    const runtimeClose = vi.spyOn(runtime, "close");
    const owner = await startGlobalHttpOwnerWithRuntime(runtime, { port: 0 });

    try {
      expect("startGlobalHttpOwnerWithRuntime" in publicApi).toBe(false);
    } finally {
      await owner.close();
    }

    expect(runtimeClose).toHaveBeenCalledOnce();
  });
});
