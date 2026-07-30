import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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

  it("advertises and applies the session default to prompts with explicit override", async () => {
    const runtime = createGlobalRuntime();
    const session = await createGlobalSession(runtime, {
      defaultRepo: "fixture",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "affinity-prompt-test",
      version: "0.1.0",
    });

    try {
      await session.server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(client.getInstructions()).toContain(
        'This session defaults to repository "fixture"',
      );

      const defaultPrompt = await client.getPrompt({
        name: "sverklo/architecture-map",
      });
      const defaultPromptText = defaultPrompt.messages
        .map((message) =>
          message.content.type === "text" ? message.content.text : ""
        )
        .join("\n");
      expect(defaultPromptText).toContain('repo:"fixture"');

      const overridePrompt = await client.getPrompt({
        name: "sverklo/architecture-map",
        arguments: { repo: "other" },
      });
      const overridePromptText = overridePrompt.messages
        .map((message) =>
          message.content.type === "text" ? message.content.text : ""
        )
        .join("\n");
      expect(overridePromptText).toContain('repo:"other"');
      expect(overridePromptText).not.toContain('repo:"fixture"');
    } finally {
      await client.close();
      await session.close();
      await runtime.close();
    }
  });
});
