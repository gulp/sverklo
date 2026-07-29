import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const testState = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    homedir: () => testState.home,
  };
});

describe("native global Streamable HTTP owner", () => {
  it("keeps two sessions isolated over one shared index owner", async () => {
    const home = mkdtempSync(join(tmpdir(), "sverklo-http-owner-home-"));
    testState.home = home;
    const repo = mkdtempSync(join(tmpdir(), "sverklo-http-owner-repo-"));
    mkdirSync(join(repo, "src"));
    writeFileSync(
      join(repo, "src", "math.ts"),
      "export function tracerAdd(a: number, b: number) { return a + b; }\n",
    );
    mkdirSync(join(home, ".sverklo"), { recursive: true });
    writeFileSync(
      join(home, ".sverklo", "registry.json"),
      JSON.stringify({
        repos: {
          fixture: {
            name: "fixture",
            path: repo,
            lastIndexed: new Date(0).toISOString(),
          },
        },
      }),
    );

    process.env.SVERKLO_EMBEDDING_PROVIDER = "openai";
    process.env.SVERKLO_OPENAI_API_KEY = "tracer-test";
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).startsWith("https://api.openai.com/")) {
        const body = JSON.parse(String(init?.body));
        const texts = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(
          JSON.stringify({
            data: texts.map((_: string, index: number) => ({
              index,
              embedding: new Array(1536).fill(0),
            })),
          }),
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const { Indexer } = await import("../indexer/indexer.js");
    const indexSpy = vi.spyOn(Indexer.prototype, "index");
    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transportA = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const transportB = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const clientA = new Client({
      name: "native-owner-tracer-a",
      version: "0.1.0",
    });
    const clientB = new Client({
      name: "native-owner-tracer-b",
      version: "0.1.0",
    });
    let sessionATerminated = false;

    try {
      await clientA.connect(transportA);
      await clientB.connect(transportB);
      expect(transportA.sessionId).toBeTruthy();
      expect(transportB.sessionId).toBeTruthy();
      expect(transportA.sessionId).not.toBe(transportB.sessionId);
      const sessionAId = transportA.sessionId!;

      const { tools } = await clientA.listTools();
      expect(tools.some((tool) => tool.name === "lookup")).toBe(true);

      const [resultA, resultB] = await Promise.all([
        clientA.callTool({
          name: "lookup",
          arguments: { repo: "fixture", symbol: "tracerAdd" },
        }),
        clientB.callTool({
          name: "lookup",
          arguments: { repo: "fixture", symbol: "tracerAdd" },
        }),
      ]);
      expect(resultA.isError).not.toBe(true);
      expect(resultB.isError).not.toBe(true);
      expect(JSON.stringify(resultA.content)).toContain("tracerAdd");
      expect(JSON.stringify(resultB.content)).toContain("tracerAdd");
      expect(indexSpy).toHaveBeenCalledTimes(1);

      await transportA.terminateSession();
      sessionATerminated = true;
      await clientA.close();

      const expiredResponse = await fetch(
        `http://127.0.0.1:${owner.port}/mcp`,
        {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18",
            "mcp-session-id": sessionAId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 99,
            method: "tools/list",
            params: {},
          }),
        },
      );
      expect(expiredResponse.status).toBe(404);

      const { tools: survivingTools } = await clientB.listTools();
      expect(survivingTools.some((tool) => tool.name === "lookup")).toBe(true);
      const survivingResult = await clientB.callTool({
        name: "lookup",
        arguments: { repo: "fixture", symbol: "tracerAdd" },
      });
      expect(survivingResult.isError).not.toBe(true);
      expect(JSON.stringify(survivingResult.content)).toContain("tracerAdd");
      expect(indexSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (!sessionATerminated) {
        await transportA.terminateSession().catch(() => undefined);
        await clientA.close().catch(() => undefined);
      }
      await transportB.terminateSession().catch(() => undefined);
      await clientB.close().catch(() => undefined);
      await owner.close();
      indexSpy.mockRestore();
      global.fetch = originalFetch;
      delete process.env.SVERKLO_EMBEDDING_PROVIDER;
      delete process.env.SVERKLO_OPENAI_API_KEY;
    }
  }, 30_000);
});
