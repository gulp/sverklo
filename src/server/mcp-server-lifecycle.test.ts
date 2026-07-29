import { describe, expect, it, vi } from "vitest";
import {
  createGlobalRuntime,
  createGlobalSession,
} from "./mcp-server.js";

describe("global MCP session lifecycle", () => {
  it("returns one promise and closes the SDK server once", async () => {
    const runtime = createGlobalRuntime();
    const session = await createGlobalSession(runtime);
    const closeSpy = vi.spyOn(session.server, "close").mockResolvedValue();

    const firstClose = session.close();
    const repeatedClose = session.close();

    expect(repeatedClose).toBe(firstClose);
    await firstClose;
    expect(closeSpy).toHaveBeenCalledOnce();
    await runtime.close();
  });
});
