import { randomUUID } from "node:crypto";
import {
  createServer,
  type Server as HttpServer,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createGlobalOwner, type GlobalOwner } from "./mcp-server.js";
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

export async function startGlobalHttpOwner(
  options: GlobalHttpOwnerOptions = {},
): Promise<GlobalHttpOwner> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8713;
  const path = options.path ?? "/mcp";
  const owner: GlobalOwner = await createGlobalOwner();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });

  await owner.server.connect(transport);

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
      await transport.handleRequest(request, response);
    } catch (error) {
      logError("Streamable HTTP request failed", error);
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
      }
      if (!response.writableEnded) {
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          }),
        );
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
    await transport.close();
    owner.close();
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
        await transport.close();
        await closeHttpServer(httpServer);
      } finally {
        owner.close();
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
