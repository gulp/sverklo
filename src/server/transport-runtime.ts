/**
 * Shared MCP runtime surface for stdio and Streamable HTTP (sverklo-1ht.8.4).
 *
 * Transports must not own indexers or databases — they bind to a shared
 * {@link SharedTransportRuntime} that holds the {@link IndexerPool} and
 * dispatches tools with a request budget (deadline + cancellation).
 */

import { createServer, type IncomingMessage } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Indexer } from "../indexer/indexer.js";
import type { IndexerPool } from "../registry/indexer-pool.js";
import type { RepoTarget } from "../registry/repo-target.js";
import { requireRepoTargetWithPolicy } from "../registry/worktree-policy.js";
import {
  isResourceError,
  ResourceError,
  toResourceErrorPayload,
} from "../utils/resource-errors.js";
import { HttpRequestError, parseDefaultRepo } from "./http-owner.js";

export interface RequestBudget {
  signal?: AbortSignal;
  /** Absolute epoch ms; when elapsed, dispatch throws RESOURCE_DEADLINE. */
  deadlineAtMs?: number;
}

export interface TransportToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type TransportToolHandler = (ctx: {
  name: string;
  args: Record<string, unknown>;
  indexer: Indexer;
  budget: RequestBudget;
}) => Promise<string>;

export interface SharedTransportRuntimeOptions {
  pool: IndexerPool;
  tools: TransportToolDefinition[];
  handlers: Record<string, TransportToolHandler>;
  /** Default request deadline from now (ms). Undefined = no deadline. */
  defaultDeadlineMs?: number;
  now?: () => number;
}

export interface StreamableHttpSurface {
  url: string;
  close(): Promise<void>;
}

export const MAX_HTTP_BODY_BYTES = 1_048_576;
export const HTTP_BODY_READ_TIMEOUT_MS = 10_000;

export class HttpBodyError extends Error {
  constructor(
    readonly status: 400 | 408 | 413,
    message: string,
    readonly code: "HTTP_BODY_TOO_LARGE" | "HTTP_BODY_TIMEOUT" | "HTTP_BODY_INVALID",
  ) {
    super(message);
    this.name = "HttpBodyError";
  }
}

/** Format a thrown failure as an MCP tool error (never success-shaped). */
export function formatTransportToolError(err: unknown): CallToolResult {
  if (isResourceError(err)) {
    const payload = toResourceErrorPayload(err);
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      isError: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

/** Throw RESOURCE_DEADLINE / INDEX_CANCELLED when the budget is exhausted. */
export function assertRequestBudget(
  budget: RequestBudget,
  operation: string,
  now: () => number = Date.now,
): void {
  if (budget.signal?.aborted) {
    throw new ResourceError("INDEX_CANCELLED", {
      operation,
      message: "Request cancelled",
      cause: budget.signal.reason instanceof Error ? budget.signal.reason : undefined,
    });
  }
  if (budget.deadlineAtMs !== undefined && now() >= budget.deadlineAtMs) {
    throw new ResourceError("RESOURCE_DEADLINE", {
      operation,
      message: `Request deadline exceeded for ${operation}`,
      details: { deadline_at_ms: budget.deadlineAtMs },
    });
  }
}

/**
 * Owns the indexer pool and tool dispatch. Each MCP Server / transport
 * instance is a thin binding — create as many as needed; they share this.
 */
export class SharedTransportRuntime {
  readonly pool: IndexerPool;
  private readonly tools: TransportToolDefinition[];
  private readonly handlers: Record<string, TransportToolHandler>;
  private readonly defaultDeadlineMs: number | undefined;
  private readonly now: () => number;

  constructor(options: SharedTransportRuntimeOptions) {
    this.pool = options.pool;
    this.tools = options.tools;
    this.handlers = options.handlers;
    this.defaultDeadlineMs = options.defaultDeadlineMs;
    this.now = options.now ?? Date.now;
  }

  /** Build a fresh MCP Server wired to this shared runtime. */
  createServer(opts: { defaultRepo?: RepoTarget } = {}): Server {
    const server = new Server(
      { name: "sverklo-transport-runtime", version: "0.0.0-test" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools,
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const budget = this.budgetFromArgs(args);
      try {
        const text = await this.dispatch(name, args, budget, opts.defaultRepo);
        return {
          content: [{ type: "text" as const, text }],
        };
      } catch (err) {
        return formatTransportToolError(err);
      }
    });

    return server;
  }

  async dispatch(
    name: string,
    args: Record<string, unknown>,
    budget: RequestBudget = {},
    defaultRepo?: RepoTarget,
  ): Promise<string> {
    assertRequestBudget(budget, name, this.now);
    const handler = this.handlers[name];
    if (!handler) {
      throw new Error(`Unknown tool: ${name}`);
    }
    const rawRepo = typeof args.repo === "string" ? args.repo : undefined;
    const repo: string | RepoTarget | undefined =
      rawRepo !== undefined
        ? requireRepoTargetWithPolicy(rawRepo)
        : defaultRepo;
    return this.pool.withIndexer(repo, async (indexer) => {
      assertRequestBudget(budget, name, this.now);
      return handler({ name, args, indexer, budget });
    });
  }

  private budgetFromArgs(args: Record<string, unknown>): RequestBudget {
    const budget: RequestBudget = {};
    if (this.defaultDeadlineMs !== undefined) {
      budget.deadlineAtMs = this.now() + this.defaultDeadlineMs;
    }
    if (typeof args.__deadline_at_ms === "number") {
      budget.deadlineAtMs = args.__deadline_at_ms;
    }
    if (args.__abort_signal instanceof AbortSignal) {
      budget.signal = args.__abort_signal;
    }
    return budget;
  }
}

/**
 * Listen with the stock MCP Streamable HTTP transport (stateless JSON).
 * Optional `?repo=` affinity is resolved once per request via parseDefaultRepo
 * (sverklo-c66.2 / c66.5) so the URL→answer path is exercised over the wire.
 */
export async function listenStreamableHttp(
  runtime: SharedTransportRuntime,
  host = "127.0.0.1",
): Promise<StreamableHttpSurface> {
  const httpServer = createServer(async (req, res) => {
    if (req.method === "POST" && (req.url === "/mcp" || req.url?.startsWith("/mcp?"))) {
      let defaultRepo: RepoTarget | undefined;
      try {
        const requestUrl = new URL(req.url, `http://${host}`);
        defaultRepo = parseDefaultRepo(requestUrl);
      } catch (err) {
        if (err instanceof HttpRequestError) {
          res.writeHead(err.status, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: err.code, message: err.message },
              id: null,
            }),
          );
          return;
        }
        throw err;
      }

      const server = runtime.createServer({ defaultRepo });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        req.setTimeout(HTTP_BODY_READ_TIMEOUT_MS, () => {
          req.destroy(
            new HttpBodyError(
              408,
              `HTTP request body was not received within ${HTTP_BODY_READ_TIMEOUT_MS} ms`,
              "HTTP_BODY_TIMEOUT",
            ),
          );
        });
        const body = await readJsonBody(req);
        req.setTimeout(0);
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (err) {
        if (!res.headersSent) {
          const status = err instanceof HttpBodyError ? err.status : err instanceof SyntaxError ? 400 : 500;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : "Internal error",
              },
              id: null,
            }),
          );
        }
      } finally {
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
      }
      return;
    }
    res.writeHead(405, { Allow: "POST" });
    res.end("Method Not Allowed");
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, host, () => resolve());
  });

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    httpServer.close();
    throw new Error("Failed to bind Streamable HTTP listener");
  }

  return {
    url: `http://${host}:${address.port}/mcp`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export async function readJsonBody(
  req: AsyncIterable<Buffer | string>,
  maxBytes = MAX_HTTP_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      throw new HttpBodyError(
        413,
        `HTTP request body exceeds the ${maxBytes}-byte limit`,
        "HTTP_BODY_TOO_LARGE",
      );
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}
