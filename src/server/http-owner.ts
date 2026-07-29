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

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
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

interface HttpSession {
  readonly session: GlobalSession;
  readonly transport: StreamableHTTPServerTransport;
}

export async function startGlobalHttpOwner(
  options: GlobalHttpOwnerOptions = {},
): Promise<GlobalHttpOwner> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8713;
  const path = options.path ?? "/mcp";
  const runtime: GlobalRuntime = createGlobalRuntime();
  const sessions = new Map<string, HttpSession>();

  const httpServer = createServer(async (request, response) => {
    const requestUrl = new URL(
      request.url ?? "/",
      "http://localhost",
    );

    if (requestUrl.pathname !== path) {
      response.writeHead(404).end("Not found");
      return;
    }

    try {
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

      const session = await createGlobalSession(runtime);
      let initializedSessionId: string | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          initializedSessionId = id;
          sessions.set(id, { session, transport });
        },
      });
      transport.onclose = () => {
        if (initializedSessionId) {
          sessions.delete(initializedSessionId);
        }
      };

      await session.server.connect(transport);
      try {
        await transport.handleRequest(request, response, body);
        if (!initializedSessionId) {
          await session.close();
        }
      } catch (error) {
        await session.close();
        throw error;
      }
    } catch (error) {
      logError("Streamable HTTP request failed", error);
      if (!response.headersSent) {
        sendJsonError(response, 500, -32603, "Internal server error");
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
    runtime.close();
    throw error;
  }

  const address = httpServer.address();
  const boundPort =
    address && typeof address === "object" ? address.port : port;
  let closed = false;

  log(`Global MCP owner listening at http://${host}:${boundPort}${path}`);

  return {
    host,
    port: boundPort,
    path,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        const closeListener = closeHttpServer(httpServer);
        await Promise.all([
          closeListener,
          ...Array.from(sessions.values(), ({ session }) => session.close()),
        ]);
      } finally {
        sessions.clear();
        runtime.close();
      }
    },
  };
}

export async function runGlobalHttpOwner(
  options: GlobalHttpOwnerOptions = {},
): Promise<void> {
  const owner = await startGlobalHttpOwner(options);
  const shutdown = async () => {
    await owner.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
