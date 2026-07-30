import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const publicationState = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    homedir: () => publicationState.home,
  };
});

vi.mock("../indexer/watcher.js", () => ({
  startWatcher: () => ({
    ready: Promise.resolve(),
    failure: undefined,
    close: vi.fn(async () => undefined),
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function expectLookup(result: Awaited<ReturnType<Client["callTool"]>>, symbol: string) {
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result.content)).toContain(symbol);
}

describe("global HTTP owner mutation publication", () => {
  it("publishes one atomic snapshot to two sessions and isolates termination", async () => {
    const home = mkdtempSync(join(tmpdir(), "sverklo-publication-home-"));
    const repo = mkdtempSync(join(tmpdir(), "sverklo-publication-repo-"));
    publicationState.home = home;
    mkdirSync(join(repo, "src"));
    const sourcePath = join(repo, "src", "value.ts");
    writeFileSync(
      sourcePath,
      "export function oldSnapshotSymbol() { return 'old'; }\n",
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

    const originalProvider = process.env.SVERKLO_EMBEDDING_PROVIDER;
    const originalKey = process.env.SVERKLO_OPENAI_API_KEY;
    const originalCompat = process.env.SVERKLO_ZILLIZ_COMPAT;
    process.env.SVERKLO_EMBEDDING_PROVIDER = "openai";
    process.env.SVERKLO_OPENAI_API_KEY = "publication-test";
    process.env.SVERKLO_ZILLIZ_COMPAT = "1";

    let announceBlockedEmbed!: () => void;
    const blockedEmbed = new Promise<void>((resolve) => {
      announceBlockedEmbed = resolve;
    });
    let releaseBlockedEmbed!: () => void;
    const blockedEmbedReleased = new Promise<void>((resolve) => {
      releaseBlockedEmbed = resolve;
    });
    let shouldBlockNewSnapshot = true;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input, init) => {
      if (!String(input).startsWith("https://api.openai.com/")) {
        return originalFetch(input, init);
      }
      const body = JSON.parse(String(init?.body));
      const texts: string[] = Array.isArray(body.input)
        ? body.input
        : [body.input];
      if (
        shouldBlockNewSnapshot &&
        texts.some((text) => text.includes("newSnapshotSymbol"))
      ) {
        shouldBlockNewSnapshot = false;
        announceBlockedEmbed();
        await blockedEmbedReleased;
      }
      return new Response(
        JSON.stringify({
          data: texts.map((_, index) => ({
            index,
            embedding: new Array(1536).fill(0),
          })),
        }),
      );
    }) as typeof fetch;

    const { createGlobalRuntime } = await import("./mcp-server.js");
    const { startGlobalHttpOwnerWithRuntime } =
      await import("./http-owner.js");
    const runtime = createGlobalRuntime();
    const owner = await startGlobalHttpOwnerWithRuntime(runtime, { port: 0 });
    const endpoint = new URL(
      `http://127.0.0.1:${owner.port}/mcp?repo=fixture`,
    );
    const transports = [0, 1].map(
      () => new StreamableHTTPClientTransport(new URL(endpoint)),
    );
    const clients = [0, 1].map(
      (index) =>
        new Client({
          name: `publication-client-${index}`,
          version: "0.1.0",
        }),
    );
    let sessionATerminated = false;

    try {
      await Promise.all(
        clients.map((client, index) => client.connect(transports[index])),
      );
      const sessionAId = transports[0].sessionId!;

      for (const client of clients) {
        expectLookup(
          await client.callTool({
            name: "lookup",
            arguments: { symbol: "oldSnapshotSymbol" },
          }),
          "oldSnapshotSymbol",
        );
      }

      writeFileSync(
        sourcePath,
        "export function newSnapshotSymbol() { return 'new'; }\n",
      );
      const mutation = runtime.pool.runMutation("fixture", (indexer) =>
        indexer.reindexFile("src/value.ts", sourcePath, "typescript"),
      );
      await blockedEmbed;

      for (const client of clients) {
        expectLookup(
          await client.callTool({
            name: "lookup",
            arguments: { symbol: "oldSnapshotSymbol" },
          }),
          "oldSnapshotSymbol",
        );
        const prematureLookup = await client.callTool({
          name: "lookup",
          arguments: { symbol: "newSnapshotSymbol" },
        });
        expect(JSON.stringify(prematureLookup.content)).not.toContain(
          "function newSnapshotSymbol",
        );
      }

      releaseBlockedEmbed();
      await mutation;

      for (const client of clients) {
        expectLookup(
          await client.callTool({
            name: "lookup",
            arguments: { symbol: "newSnapshotSymbol" },
          }),
          "newSnapshotSymbol",
        );
        const replacedLookup = await client.callTool({
          name: "lookup",
          arguments: { symbol: "oldSnapshotSymbol" },
        });
        expect(JSON.stringify(replacedLookup.content)).not.toContain(
          "function oldSnapshotSymbol",
        );
      }

      await transports[0].terminateSession();
      sessionATerminated = true;
      await clients[0].close();

      const expiredResponse = await fetch(endpoint, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
          "mcp-session-id": sessionAId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(expiredResponse.status).toBe(404);
      expectLookup(
        await clients[1].callTool({
          name: "lookup",
          arguments: { symbol: "newSnapshotSymbol" },
        }),
        "newSnapshotSymbol",
      );
    } finally {
      releaseBlockedEmbed();
      if (!sessionATerminated) {
        await transports[0].terminateSession().catch(() => undefined);
        await clients[0].close().catch(() => undefined);
      }
      await transports[1].terminateSession().catch(() => undefined);
      await clients[1].close().catch(() => undefined);
      await owner.close().catch(() => undefined);
      global.fetch = originalFetch;
      if (originalProvider === undefined) {
        delete process.env.SVERKLO_EMBEDDING_PROVIDER;
      } else {
        process.env.SVERKLO_EMBEDDING_PROVIDER = originalProvider;
      }
      if (originalKey === undefined) {
        delete process.env.SVERKLO_OPENAI_API_KEY;
      } else {
        process.env.SVERKLO_OPENAI_API_KEY = originalKey;
      }
      if (originalCompat === undefined) {
        delete process.env.SVERKLO_ZILLIZ_COMPAT;
      } else {
        process.env.SVERKLO_ZILLIZ_COMPAT = originalCompat;
      }
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);
});
