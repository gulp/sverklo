import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  it("validates and isolates repository-affined sessions over one owner", async () => {
    const home = mkdtempSync(join(tmpdir(), "sverklo-http-owner-home-"));
    testState.home = home;
    const repo = mkdtempSync(join(tmpdir(), "sverklo-http-owner-repo-"));
    const otherRepo = mkdtempSync(
      join(tmpdir(), "sverklo-http-owner-other-repo-"),
    );
    mkdirSync(join(repo, "src"));
    mkdirSync(join(otherRepo, "src"));
    const sourcePath = join(repo, "src", "math.ts");
    writeFileSync(
      sourcePath,
      "export function tracerAdd(a: number, b: number) { return a + b; }\n",
    );
    writeFileSync(
      join(otherRepo, "src", "other.ts"),
      "export function otherSymbol() { return 'other'; }\n",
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
          other: {
            name: "other",
            path: otherRepo,
            lastIndexed: new Date(0).toISOString(),
          },
        },
      }),
    );

    const originalEmbeddingProvider =
      process.env.SVERKLO_EMBEDDING_PROVIDER;
    const originalOpenAiKey = process.env.SVERKLO_OPENAI_API_KEY;
    const originalZillizCompat = process.env.SVERKLO_ZILLIZ_COMPAT;
    process.env.SVERKLO_EMBEDDING_PROVIDER = "openai";
    process.env.SVERKLO_OPENAI_API_KEY = "tracer-test";
    process.env.SVERKLO_ZILLIZ_COMPAT = "1";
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
    const originalIndex = Indexer.prototype.index;
    let activeIndexes = 0;
    let maxActiveIndexes = 0;
    const indexSpy = vi.spyOn(Indexer.prototype, "index").mockImplementation(
      async function (this: Indexer) {
        activeIndexes++;
        maxActiveIndexes = Math.max(maxActiveIndexes, activeIndexes);
        try {
          await originalIndex.call(this);
        } finally {
          activeIndexes--;
        }
      },
    );
    const reindexSpy = vi.spyOn(Indexer.prototype, "reindexFile");
    const { trajectoryBuffer } = await import("./trajectory.js");
    trajectoryBuffer.clear();
    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transportA = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp?repo=fixture`),
    );
    const transportB = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp?repo=other`),
    );
    const bareTransport = new StreamableHTTPClientTransport(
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
    const bareClient = new Client({
      name: "native-owner-tracer-bare",
      version: "0.1.0",
    });
    let sessionATerminated = false;
    let ownerClosed = false;

    try {
      const malformed = await fetch(
        `http://127.0.0.1:${owner.port}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        },
      );
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({
        error: { code: -32700 },
      });

      const initializeBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "invalid-affinity", version: "0.1.0" },
        },
      });
      for (const [query, expectedMessage] of [
        ["?repo=", 'must not be empty'],
        [
          "?repo=fixture&repo=other",
          'must contain at most one "repo" parameter',
        ],
        ["?repo=missing", 'Unknown repository "missing"'],
      ] as const) {
        const response = await fetch(
          `http://127.0.0.1:${owner.port}/mcp${query}`,
          {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            },
            body: initializeBody,
          },
        );
        expect(response.status, query).toBe(400);
        expect(response.headers.get("mcp-session-id"), query).toBeNull();
        await expect(response.json()).resolves.toMatchObject({
          error: {
            code: -32602,
            message: expect.stringContaining(expectedMessage),
          },
        });
      }

      const oversized = await fetch(
        `http://127.0.0.1:${owner.port}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: " ".repeat(64 * 1024 + 1),
        },
      );
      expect(oversized.status).toBe(413);

      await clientA.connect(transportA);
      await clientB.connect(transportB);
      await bareClient.connect(bareTransport);
      expect(transportA.sessionId).toBeTruthy();
      expect(transportB.sessionId).toBeTruthy();
      expect(transportA.sessionId).not.toBe(transportB.sessionId);
      const sessionAId = transportA.sessionId!;

      const { tools } = await clientA.listTools();
      expect(tools.some((tool) => tool.name === "lookup")).toBe(true);

      const [resultA, resultB] = await Promise.all([
        clientA.callTool({
          name: "lookup",
          arguments: { symbol: "tracerAdd" },
        }),
        clientB.callTool({
          name: "lookup",
          arguments: { symbol: "otherSymbol" },
        }),
      ]);
      expect(resultA.isError).not.toBe(true);
      expect(resultB.isError).not.toBe(true);
      expect(JSON.stringify(resultA.content)).toContain("tracerAdd");
      expect(JSON.stringify(resultB.content)).toContain("otherSymbol");
      expect(indexSpy).toHaveBeenCalledTimes(2);

      const overrideResult = await clientB.callTool({
        name: "lookup",
        arguments: { repo: "fixture", symbol: "tracerAdd" },
      });
      expect(overrideResult.isError).not.toBe(true);
      expect(JSON.stringify(overrideResult.content)).toContain("tracerAdd");

      const listedRepos = await clientA.callTool({
        name: "list_repos",
        arguments: {},
      });
      expect(listedRepos.isError).not.toBe(true);
      expect(JSON.stringify(listedRepos.content)).toContain("fixture");
      expect(JSON.stringify(listedRepos.content)).toContain("other");

      const ambiguousBareResult = await bareClient.callTool({
        name: "lookup",
        arguments: { symbol: "tracerAdd" },
      });
      expect(ambiguousBareResult.isError).toBe(true);
      expect(JSON.stringify(ambiguousBareResult.content)).toContain(
        "Multiple repositories registered",
      );

      maxActiveIndexes = 0;
      const [clearA, clearB] = await Promise.all([
        clientA.callTool({
          name: "clear_index",
          arguments: { repo: "fixture" },
        }),
        clientB.callTool({
          name: "clear_index",
          arguments: { repo: "fixture" },
        }),
      ]);
      expect(clearA.isError).not.toBe(true);
      expect(clearB.isError).not.toBe(true);
      expect(maxActiveIndexes).toBe(1);
      expect(indexSpy).toHaveBeenCalledTimes(4);

      let repeatedA = resultA;
      for (let i = 0; i < 3; i++) {
        repeatedA = await clientA.callTool({
          name: "lookup",
          arguments: { repo: "fixture", symbol: "tracerAdd" },
        });
      }
      expect(JSON.stringify(repeatedA.content)).toContain(
        "You've called `lookup` 4 times",
      );
      expect(trajectoryBuffer.snapshot()).toEqual([]);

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
      expect(JSON.stringify(survivingResult.content)).not.toContain(
        "You've called `lookup` 4 times",
      );
      expect(indexSpy).toHaveBeenCalledTimes(4);

      writeFileSync(
        sourcePath,
        "export function watchedSymbol() { return 42; }\n",
      );
      let watchedResult = "";
      for (let attempt = 0; attempt < 50; attempt++) {
        const response = await clientB.callTool({
          name: "lookup",
          arguments: { repo: "fixture", symbol: "watchedSymbol" },
        });
        watchedResult = JSON.stringify(response.content);
        if (watchedResult.includes("watchedSymbol")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(watchedResult).toContain("watchedSymbol");
      expect(reindexSpy).toHaveBeenCalled();

      const firstClose = owner.close();
      const repeatedClose = owner.close();
      expect(repeatedClose).toBe(firstClose);
      await firstClose;
      ownerClosed = true;
      await expect(clientB.listTools()).rejects.toThrow();
      const reindexesAtClose = reindexSpy.mock.calls.length;
      writeFileSync(
        sourcePath,
        "export function afterOwnerClose() { return 7; }\n",
      );
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(reindexSpy).toHaveBeenCalledTimes(reindexesAtClose);
    } finally {
      if (!sessionATerminated) {
        await transportA.terminateSession().catch(() => undefined);
        await clientA.close().catch(() => undefined);
      }
      await transportB.terminateSession().catch(() => undefined);
      await clientB.close().catch(() => undefined);
      await bareTransport.terminateSession().catch(() => undefined);
      await bareClient.close().catch(() => undefined);
      if (!ownerClosed) await owner.close().catch(() => undefined);
      indexSpy.mockRestore();
      reindexSpy.mockRestore();
      global.fetch = originalFetch;
      if (originalEmbeddingProvider === undefined) {
        delete process.env.SVERKLO_EMBEDDING_PROVIDER;
      } else {
        process.env.SVERKLO_EMBEDDING_PROVIDER =
          originalEmbeddingProvider;
      }
      if (originalOpenAiKey === undefined) {
        delete process.env.SVERKLO_OPENAI_API_KEY;
      } else {
        process.env.SVERKLO_OPENAI_API_KEY = originalOpenAiKey;
      }
      if (originalZillizCompat === undefined) {
        delete process.env.SVERKLO_ZILLIZ_COMPAT;
      } else {
        process.env.SVERKLO_ZILLIZ_COMPAT = originalZillizCompat;
      }
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
      rmSync(otherRepo, { recursive: true, force: true });
    }
  }, 30_000);
});
