import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  createGlobalRuntime,
  createGlobalSession,
  type GlobalRuntime,
  type GlobalSession,
} from "./mcp-server.js";
import { log, logError } from "../utils/logger.js";

export interface GlobalHttpOwner {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly path: string;
  close(): Promise<void>;
}

export interface GlobalHttpOwnerOptions {
  host?: "127.0.0.1";
  port?: number;
  path?: string;
}

function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

const MAX_INITIALIZATION_BYTES = 64 * 1024;

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_INITIALIZATION_BYTES) {
      throw new HttpRequestError(
        413,
        -32000,
        "Initialization request is too large",
      );
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpRequestError(400, -32700, "Parse error");
  }
}

function sendJsonError(
  response: import("node:http").ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  }));
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    if (url.origin !== origin) return false;
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return (
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

interface ManagedHttpSession {
  readonly session: GlobalSession;
  readonly transport: StreamableHTTPServerTransport;
  close(): Promise<void>;
}

class HttpSessionRegistry {
  readonly #sessions = new Map<string, ManagedHttpSession>();

  get(id: string): ManagedHttpSession | undefined {
    return this.#sessions.get(id);
  }

  add(id: string, session: ManagedHttpSession): void {
    this.#sessions.set(id, session);
  }

  remove(id: string, session: ManagedHttpSession): void {
    if (this.#sessions.get(id) === session) {
      this.#sessions.delete(id);
    }
  }

  values(): IterableIterator<ManagedHttpSession> {
    return this.#sessions.values();
  }

  clear(): void {
    this.#sessions.clear();
  }
}

function createManagedHttpSession(
  session: GlobalSession,
  transport: StreamableHTTPServerTransport,
  remove: () => void,
): ManagedHttpSession {
  let closePromise: Promise<void> | undefined;
  return {
    session,
    transport,
    close: () => {
      if (closePromise) return closePromise;
      remove();
      closePromise = Promise.resolve().then(() => session.close());
      return closePromise;
    },
  };
}

function parseDefaultRepo(
  requestUrl: URL,
  runtime: GlobalRuntime,
): string | undefined {
  const repoValues = requestUrl.searchParams.getAll("repo");
  if (repoValues.length === 0) return undefined;
  if (repoValues.length > 1) {
    throw new HttpRequestError(
      400,
      -32602,
      'Initialization URL must contain at most one "repo" parameter',
    );
  }
  const repo = repoValues[0];
  if (repo.trim().length === 0) {
    throw new HttpRequestError(
      400,
      -32602,
      'Initialization URL "repo" parameter must not be empty',
    );
  }
  const registeredRepos = runtime.pool.listRepos();
  if (!registeredRepos.includes(repo)) {
    throw new HttpRequestError(
      400,
      -32602,
      `Unknown repository "${repo}". Registered repositories: ` +
        (registeredRepos.join(", ") || "(none)"),
    );
  }
  return repo;
}

export function startGlobalHttpOwner(
  options: GlobalHttpOwnerOptions = {},
): Promise<GlobalHttpOwner> {
  return startGlobalHttpOwnerWithRuntime(createGlobalRuntime(), options);
}

export async function startGlobalHttpOwnerWithRuntime(
  runtime: GlobalRuntime,
  options: GlobalHttpOwnerOptions = {},
): Promise<GlobalHttpOwner> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8713;
  const path = options.path ?? "/mcp";
  const sessions = new HttpSessionRegistry();
  const startingSessions = new Set<ManagedHttpSession>();
  let closing = false;

  const httpServer = createServer(async (request, response) => {
    try {
      let requestUrl: URL;
      try {
        requestUrl = new URL(request.url ?? "/", "http://localhost");
      } catch {
        throw new HttpRequestError(400, -32602, "Invalid request URL");
      }

      if (requestUrl.pathname !== path) {
        response.writeHead(404).end("Not found");
        return;
      }

      if (!isAllowedOrigin(request.headers.origin)) {
        sendJsonError(response, 403, -32000, "Invalid Origin header");
        return;
      }

      if (closing) {
        sendJsonError(response, 503, -32000, "Server is shutting down");
        return;
      }

      const sessionId = request.headers["mcp-session-id"];
      if (typeof sessionId === "string") {
        const existing = sessions.get(sessionId);
        if (!existing) {
          sendJsonError(response, 404, -32001, "Session not found");
          return;
        }
        await existing.transport.handleRequest(request, response);
        return;
      }

      if (request.method !== "POST") {
        sendJsonError(
          response,
          400,
          -32000,
          "Mcp-Session-Id header is required",
        );
        return;
      }

      const body = await readJsonBody(request);
      if (!isInitializeRequest(body)) {
        sendJsonError(
          response,
          400,
          -32000,
          "Only initialization requests may omit Mcp-Session-Id",
        );
        return;
      }

      const defaultRepo = parseDefaultRepo(requestUrl, runtime);
      const session = await createGlobalSession(runtime, { defaultRepo });
      if (closing) {
        await session.close();
        sendJsonError(response, 503, -32000, "Server is shutting down");
        return;
      }
      let initializedSessionId: string | undefined;
      let managedSession: ManagedHttpSession;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          initializedSessionId = id;
          startingSessions.delete(managedSession);
          sessions.add(id, managedSession);
        },
        onsessionclosed: async (id) => {
          await sessions.get(id)?.close();
        },
      });
      managedSession = createManagedHttpSession(
        session,
        transport,
        () => {
          if (initializedSessionId) {
            sessions.remove(initializedSessionId, managedSession);
          }
          startingSessions.delete(managedSession);
        },
      );
      startingSessions.add(managedSession);
      transport.onclose = () => {
        void managedSession.close().catch((error) => {
          logError("Failed to close global HTTP session", error);
        });
      };

      try {
        await session.server.connect(transport);
        await transport.handleRequest(request, response, body);
        if (!initializedSessionId) {
          await managedSession.close();
        }
      } catch (error) {
        try {
          await managedSession.close();
        } catch (closeError) {
          throw new AggregateError(
            [error, closeError],
            "Failed to initialize global HTTP session",
          );
        }
        throw error;
      } finally {
        startingSessions.delete(managedSession);
      }
    } catch (error) {
      if (!(error instanceof HttpRequestError)) {
        logError("Streamable HTTP request failed", error);
      }
      if (!response.headersSent) {
        if (error instanceof HttpRequestError) {
          sendJsonError(response, error.status, error.code, error.message);
        } else {
          sendJsonError(response, 500, -32603, "Internal server error");
        }
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, host, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    try {
      await runtime.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Failed to start global HTTP owner",
      );
    }
    throw error;
  }

  const address = httpServer.address();
  const boundPort =
    address && typeof address === "object" ? address.port : port;
  let closePromise: Promise<void> | undefined;

  log(`Global MCP owner listening at http://${host}:${boundPort}${path}`);

  return {
    host,
    port: boundPort,
    path,
    close: () => {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const errors: unknown[] = [];
        const sessionObjects = new Set([
          ...sessions.values(),
          ...startingSessions,
        ]);
        const listenerClose = closeHttpServer(httpServer).then(
          () => ({ status: "fulfilled" as const }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
        const sessionResults = await Promise.allSettled(
          Array.from(sessionObjects, (session) => session.close()),
        );
        httpServer.closeIdleConnections();
        const listenerResult = await listenerClose;
        if (listenerResult.status === "rejected") {
          errors.push(listenerResult.reason);
        }
        for (const result of sessionResults) {
          if (result.status === "rejected") errors.push(result.reason);
        }
        sessions.clear();
        startingSessions.clear();
        try {
          await runtime.close();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, "Failed to close global HTTP owner");
        }
      })();
      return closePromise;
    },
  };
}

export async function runGlobalHttpOwner(
  options: GlobalHttpOwnerOptions = {},
): Promise<void> {
  const owner = await startGlobalHttpOwner(options);
  const shutdown = async () => {
    try {
      await owner.close();
      process.exit(0);
    } catch (error) {
      logError("Failed to close global HTTP owner", error);
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
