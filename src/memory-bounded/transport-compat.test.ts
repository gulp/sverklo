/**
 * Transport compatibility integration tests (sverklo-1ht.8.4).
 *
 * Stdio (InMemoryTransport) and Streamable HTTP share one
 * SharedTransportRuntime / IndexerPool. Verifies successful MCP tool
 * schemas, explicit resource errors, cancellation, deadlines, and that
 * transports do not own indexers or databases.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_CONFIG_DEFAULTS } from "../utils/resource-config.js";
import { ResourceError } from "../utils/resource-errors.js";
import { searchTool } from "../server/tools/search.js";
import { findReferencesTool } from "../server/tools/find-references.js";
import { impactTool } from "../server/tools/impact.js";
import { indexStatusTool } from "../server/tools/index-status.js";
import {
  SharedTransportRuntime,
  assertRequestBudget,
  formatTransportToolError,
  listenStreamableHttp,
  type TransportToolDefinition,
} from "../server/transport-runtime.js";

const fixtures = vi.hoisted(() => ({
  repos: {} as Record<
    string,
    { path: string; name: string; lastIndexed: string }
  >,
  instances: [] as Array<{
    rootPath: string;
    index: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    closed: boolean;
    searchCalls: string[];
    refsCalls: string[];
    impactCalls: string[];
  }>,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    rootPath: string;
    index = vi.fn(async () => undefined);
    closed = false;
    close = vi.fn(() => { this.closed = true; });
    searchCalls: string[] = [];
    refsCalls: string[] = [];
    impactCalls: string[] = [];
    constructor(config: { rootPath: string }) {
      this.rootPath = config.rootPath;
      fixtures.instances.push(this as never);
    }
  },
}));

vi.mock("../utils/config.js", () => ({
  getProjectConfig: (rootPath: string) => ({
    rootPath,
    dbPath: join(rootPath, "index.db"),
  }),
}));

vi.mock("../registry/registry.js", () => ({
  getRegistry: () => fixtures.repos,
}));

const { IndexerPool } = await import("../registry/indexer-pool.js");

const TOOL_SCHEMAS: TransportToolDefinition[] = [
  injectRepo(searchTool),
  injectRepo(findReferencesTool),
  injectRepo(impactTool),
  injectRepo(indexStatusTool),
];

function injectRepo(tool: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}): TransportToolDefinition {
  const schema = structuredClone(tool.inputSchema) as {
    type: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  schema.properties = {
    ...(schema.properties ?? {}),
    repo: {
      type: "string",
      description: "Registered repository name",
    },
  };
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: schema,
  };
}

function buildRuntime(pool: IndexerPool): SharedTransportRuntime {
  return new SharedTransportRuntime({
    pool,
    tools: TOOL_SCHEMAS,
    handlers: {
      search: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "search");
        const query = String(args.query ?? "");
        (indexer as { searchCalls: string[] }).searchCalls.push(query);
        return JSON.stringify({
          ok: true,
          tool: "search",
          query,
          root: indexer.rootPath,
        });
      },
      refs: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "refs");
        const symbol = String(args.symbol ?? "");
        (indexer as { refsCalls: string[] }).refsCalls.push(symbol);
        return JSON.stringify({
          ok: true,
          tool: "refs",
          symbol,
          root: indexer.rootPath,
        });
      },
      impact: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "impact");
        const symbol = String(args.symbol ?? "");
        (indexer as { impactCalls: string[] }).impactCalls.push(symbol);
        return JSON.stringify({
          ok: true,
          tool: "impact",
          symbol,
          root: indexer.rootPath,
        });
      },
      status: async ({ indexer, budget }) => {
        assertRequestBudget(budget, "status");
        return JSON.stringify({
          ok: true,
          tool: "status",
          root: indexer.rootPath,
          resident: pool.residentCount(),
        });
      },
    },
  });
}

async function connectStdioClient(runtime: SharedTransportRuntime): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = runtime.createServer();
  await server.connect(serverTransport);
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

async function connectHttpClient(url: string): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close();
      await transport.close();
    },
  };
}

function textPayload(result: {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): { text: string; isError: boolean; json?: unknown } {
  const block = result.content.find((c) => c.type === "text");
  const text = block && "text" in block ? String(block.text) : "";
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { text, isError: result.isError === true, json };
}

describe("transport compatibility (stdio + Streamable HTTP)", () => {
  let fixtureRoot: string;
  let pool: IndexerPool;
  let runtime: SharedTransportRuntime;
  let httpSurface: Awaited<ReturnType<typeof listenStreamableHttp>> | null =
    null;
  let stdio: Awaited<ReturnType<typeof connectStdioClient>> | null = null;
  let http: Awaited<ReturnType<typeof connectHttpClient>> | null = null;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "sverklo-transport-compat-"));
    const repoPath = join(fixtureRoot, "repo-a");
    mkdirSync(repoPath);
    fixtures.repos = {
      alpha: {
        path: repoPath,
        name: "alpha",
        lastIndexed: new Date(0).toISOString(),
      },
      beta: {
        path: join(fixtureRoot, "repo-b"),
        name: "beta",
        lastIndexed: new Date(0).toISOString(),
      },
    };
    mkdirSync(fixtures.repos.beta.path);
    fixtures.instances.length = 0;
    pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
    });
    runtime = buildRuntime(pool);
  });

  afterEach(async () => {
    if (http) await http.close().catch(() => undefined);
    if (stdio) await stdio.close().catch(() => undefined);
    if (httpSurface) await httpSurface.close().catch(() => undefined);
    http = null;
    stdio = null;
    httpSurface = null;
    pool.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("lists identical successful tool schemas on both transports", async () => {
    httpSurface = await listenStreamableHttp(runtime);
    stdio = await connectStdioClient(runtime);
    http = await connectHttpClient(httpSurface.url);

    const [stdioTools, httpTools] = await Promise.all([
      stdio.client.listTools(),
      http.client.listTools(),
    ]);

    const stdioNames = stdioTools.tools.map((t) => t.name).sort();
    const httpNames = httpTools.tools.map((t) => t.name).sort();
    expect(stdioNames).toEqual(["impact", "refs", "search", "status"]);
    expect(httpNames).toEqual(stdioNames);

    for (const name of ["search", "refs", "impact", "status"] as const) {
      const a = stdioTools.tools.find((t) => t.name === name);
      const b = httpTools.tools.find((t) => t.name === name);
      expect(a?.description).toBe(b?.description);
      expect(a?.inputSchema).toEqual(b?.inputSchema);
    }
  });

  it("shares one IndexerPool across overlapping search/refs/impact", async () => {
    httpSurface = await listenStreamableHttp(runtime);
    stdio = await connectStdioClient(runtime);
    http = await connectHttpClient(httpSurface.url);

    const results = await Promise.all([
      stdio.client.callTool({
        name: "search",
        arguments: { query: "auth", repo: "alpha" },
      }),
      http.client.callTool({
        name: "refs",
        arguments: { symbol: "Indexer", repo: "alpha" },
      }),
      stdio.client.callTool({
        name: "impact",
        arguments: { symbol: "Indexer", repo: "alpha" },
      }),
      http.client.callTool({
        name: "search",
        arguments: { query: "embed", repo: "alpha" },
      }),
      http.client.callTool({
        name: "status",
        arguments: { repo: "alpha" },
      }),
    ]);

    for (const result of results) {
      const parsed = textPayload(result as never);
      expect(parsed.isError).toBe(false);
      expect(parsed.json).toMatchObject({ ok: true });
    }

    // One resident indexer — transports must not create private DBs/indexers.
    expect(pool.residentCount()).toBe(1);
    expect(fixtures.instances).toHaveLength(1);
    expect(fixtures.instances[0].searchCalls).toEqual(
      expect.arrayContaining(["auth", "embed"]),
    );
    expect(fixtures.instances[0].refsCalls).toEqual(["Indexer"]);
    expect(fixtures.instances[0].impactCalls).toEqual(["Indexer"]);
  });

  it("surfaces RESOURCE_DEADLINE as isError on both transports", async () => {
    httpSurface = await listenStreamableHttp(runtime);
    stdio = await connectStdioClient(runtime);
    http = await connectHttpClient(httpSurface.url);

    const past = Date.now() - 1;
    const [stdioResult, httpResult] = await Promise.all([
      stdio.client.callTool({
        name: "search",
        arguments: {
          query: "late",
          repo: "alpha",
          __deadline_at_ms: past,
        },
      }),
      http.client.callTool({
        name: "refs",
        arguments: {
          symbol: "late",
          repo: "alpha",
          __deadline_at_ms: past,
        },
      }),
    ]);

    for (const result of [stdioResult, httpResult]) {
      const parsed = textPayload(result as never);
      expect(parsed.isError).toBe(true);
      expect(parsed.json).toMatchObject({
        ok: false,
        error: { code: "RESOURCE_DEADLINE" },
      });
    }
  });

  it("surfaces INDEX_CANCELLED as isError (stdio path)", async () => {
    stdio = await connectStdioClient(runtime);
    // AbortSignal cannot cross JSON-RPC HTTP; exercise via direct dispatch
    // (same formatter both transports use) and stdio in-process budget.
    const ac = new AbortController();
    ac.abort(new Error("caller cancel"));
    await expect(
      runtime.dispatch(
        "search",
        { query: "x", repo: "alpha" },
        { signal: ac.signal },
      ),
    ).rejects.toBeInstanceOf(ResourceError);

    const formatted = formatTransportToolError(
      new ResourceError("INDEX_CANCELLED", {
        operation: "search",
        message: "Request cancelled",
      }),
    );
    expect(formatted.isError).toBe(true);
    const body = JSON.parse(String(formatted.content[0].text));
    expect(body).toMatchObject({
      ok: false,
      error: { code: "INDEX_CANCELLED" },
    });
  });

  it("does not treat resource failures as success-shaped responses", () => {
    const err = new ResourceError("RETRIEVAL_BUDGET_EXCEEDED", {
      operation: "search",
    });
    const result = formatTransportToolError(err);
    expect(result.isError).toBe(true);
    const payload = JSON.parse(String(result.content[0].text));
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("RETRIEVAL_BUDGET_EXCEEDED");
  });

  it("keeps two-repository overlapping traffic bounded for 100 cycles", async () => {
    const started = performance.now();
    const operations = ["search", "refs", "impact"] as const;
    for (let cycle = 0; cycle < 100; cycle++) {
      const repo = cycle % 2 === 0 ? "alpha" : "beta";
      await Promise.all([
        ...operations.map((name) => runtime.dispatch(
          name,
          name === "search"
            ? { query: `cycle-${cycle}`, repo }
            : { symbol: `Symbol${cycle}`, repo },
        )),
        pool.withIndexer(repo, (indexer) => indexer.index()),
      ]);
      expect(pool.residentCount()).toBeLessThanOrEqual(2);
      expect(fixtures.instances.every((instance) => !instance.closed)).toBe(true);
    }
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(10_000);
    expect(fixtures.instances.length).toBeLessThanOrEqual(2);
  });
});
