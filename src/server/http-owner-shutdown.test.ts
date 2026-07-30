import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const shutdownState = vi.hoisted(() => ({
  runtimeClose: vi.fn<() => Promise<void>>(),
  sessionCloseBehaviors: [] as Array<() => Promise<void>>,
  sessionConnectErrors: [] as Error[],
  servers: [] as Array<{ close(): Promise<void> }>,
  logError: vi.fn(),
}));

vi.mock("../utils/logger.js", () => ({
  log: vi.fn(),
  logError: shutdownState.logError,
}));

vi.mock("./mcp-server.js", async () => {
  const { Server } = await import(
    "@modelcontextprotocol/sdk/server/index.js"
  );
  return {
    createGlobalRuntime: () => ({
      pool: {},
      close: shutdownState.runtimeClose,
    }),
    createGlobalSession: async () => {
      const server = new Server(
        { name: "shutdown-test", version: "0.1.0" },
        { capabilities: {} },
      );
      const connectError = shutdownState.sessionConnectErrors.shift();
      if (connectError) {
        vi.spyOn(server, "connect").mockRejectedValue(connectError);
      }
      shutdownState.servers.push(server);
      const behavior = shutdownState.sessionCloseBehaviors.shift()!;
      return {
        server,
        close: async () => {
          try {
            await behavior();
          } finally {
            await server.close();
          }
        },
      };
    },
  };
});

afterEach(() => {
  shutdownState.servers.length = 0;
});

describe("global HTTP owner shutdown", () => {
  it("rejects invalid origins before MCP request handling", async () => {
    shutdownState.runtimeClose.mockResolvedValue();
    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const endpoint = `http://127.0.0.1:${owner.port}/mcp`;

    try {
      for (const origin of [
        "null",
        "not an origin",
        "https://example.com",
        "http://localhost.example.com",
        "http://localhost/",
      ]) {
        const response = await fetch(endpoint, {
          method: "GET",
          headers: { origin },
        });
        expect(response.status, origin).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "Invalid Origin header" },
        });
      }
      expect(shutdownState.sessionCloseBehaviors).toHaveLength(0);
    } finally {
      await owner.close();
      shutdownState.runtimeClose.mockReset();
    }
  });

  it("accepts absent and loopback origins", async () => {
    shutdownState.runtimeClose.mockResolvedValue();
    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const endpoint = `http://127.0.0.1:${owner.port}/mcp`;

    try {
      for (const origin of [
        undefined,
        "http://localhost",
        "https://127.0.0.1:444",
        "http://[::1]",
      ]) {
        const response = await fetch(endpoint, {
          method: "GET",
          headers: origin === undefined ? undefined : { origin },
        });
        expect(response.status, origin).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "Mcp-Session-Id header is required" },
        });
      }
      expect(shutdownState.sessionCloseBehaviors).toHaveLength(0);
    } finally {
      await owner.close();
      shutdownState.runtimeClose.mockReset();
    }
  });

  it("closes an initialized session exactly once when the client terminates it", async () => {
    const sessionClose = vi.fn(async () => undefined);
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionCloseBehaviors.push(sessionClose);

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const client = new Client({
      name: "terminating-client",
      version: "0.1.0",
    });

    try {
      await client.connect(transport);
      await transport.terminateSession();
      await vi.waitFor(() => {
        expect(sessionClose).toHaveBeenCalledOnce();
      });
      await client.close();
      await owner.close();
      expect(sessionClose).toHaveBeenCalledOnce();
    } finally {
      await client.close().catch(() => undefined);
      await owner.close().catch(() => undefined);
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
    }
  });

  it("removes and closes only the terminated session while another session survives", async () => {
    const closeA = vi.fn(async () => undefined);
    const closeB = vi.fn(async () => undefined);
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionCloseBehaviors.push(closeA, closeB);

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const endpoint = `http://127.0.0.1:${owner.port}/mcp`;
    const transports = [0, 1].map(
      () => new StreamableHTTPClientTransport(new URL(endpoint)),
    );
    const clients = [0, 1].map(
      (index) => new Client({
        name: `isolated-client-${index}`,
        version: "0.1.0",
      }),
    );

    try {
      await Promise.all(
        clients.map((client, index) => client.connect(transports[index])),
      );
      const sessionAId = transports[0].sessionId!;

      await transports[0].terminateSession();
      await vi.waitFor(() => {
        expect(closeA).toHaveBeenCalledOnce();
      });
      expect(closeB).not.toHaveBeenCalled();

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
      await expect(clients[1].ping()).resolves.toEqual({});

      await owner.close();
      expect(closeA).toHaveBeenCalledOnce();
      expect(closeB).toHaveBeenCalledOnce();
    } finally {
      await Promise.all(
        clients.map((client) => client.close().catch(() => undefined)),
      );
      await owner.close().catch(() => undefined);
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
      shutdownState.servers.length = 0;
    }
  });

  it("closes an open SSE stream before awaiting listener shutdown", async () => {
    const sessionClose = vi.fn(async () => undefined);
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionCloseBehaviors.push(sessionClose);

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const endpoint = `http://127.0.0.1:${owner.port}/mcp`;
    const transport = new StreamableHTTPClientTransport(new URL(endpoint));
    const client = new Client({
      name: "open-sse-client",
      version: "0.1.0",
    });

    try {
      await client.connect(transport);
      const duplicateStream = await fetch(endpoint, {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          "mcp-session-id": transport.sessionId!,
        },
      });
      expect(duplicateStream.status).toBe(409);
      await expect(duplicateStream.json()).resolves.toMatchObject({
        error: {
          message: "Conflict: Only one SSE stream is allowed per session",
        },
      });

      await owner.close();

      expect(sessionClose).toHaveBeenCalledOnce();
      expect(shutdownState.runtimeClose).toHaveBeenCalledOnce();
    } finally {
      await client.close().catch(() => undefined);
      await owner.close().catch(() => undefined);
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
      shutdownState.servers.length = 0;
    }
  });

  it("closes a session once when client termination races owner shutdown", async () => {
    let releaseSessionClose!: () => void;
    const sessionCloseReleased = new Promise<void>((resolve) => {
      releaseSessionClose = resolve;
    });
    const sessionClose = vi.fn(async () => {
      await sessionCloseReleased;
    });
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionCloseBehaviors.push(sessionClose);

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const client = new Client({
      name: "racing-client",
      version: "0.1.0",
    });

    try {
      await client.connect(transport);
      const termination = transport.terminateSession().catch((error) => error);
      const ownerClose = owner.close();
      await vi.waitFor(() => {
        expect(sessionClose).toHaveBeenCalledOnce();
      });

      releaseSessionClose();
      await Promise.all([termination, ownerClose]);
      expect(sessionClose).toHaveBeenCalledOnce();
      expect(shutdownState.runtimeClose).toHaveBeenCalledOnce();
    } finally {
      releaseSessionClose();
      await client.close().catch(() => undefined);
      await owner.close().catch(() => undefined);
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
      shutdownState.servers.length = 0;
    }
  });

  it("uses transport close as a fallback for owned session cleanup", async () => {
    const sessionClose = vi.fn(async () => undefined);
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionCloseBehaviors.push(sessionClose);

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const client = new Client({
      name: "disconnecting-client",
      version: "0.1.0",
    });

    try {
      await client.connect(transport);
      await shutdownState.servers[0].close();
      await vi.waitFor(() => {
        expect(sessionClose).toHaveBeenCalledOnce();
      });
      await owner.close();
      expect(sessionClose).toHaveBeenCalledOnce();
    } finally {
      await client.close().catch(() => undefined);
      await owner.close().catch(() => undefined);
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
      shutdownState.servers.length = 0;
    }
  });

  it("waits for every session, closes the runtime, and reports all failures", async () => {
    let releaseSlowClose!: () => void;
    const slowCloseReleased = new Promise<void>((resolve) => {
      releaseSlowClose = resolve;
    });
    let slowCloseFinished = false;
    shutdownState.runtimeClose.mockRejectedValue(
      new Error("runtime close failed"),
    );
    shutdownState.sessionCloseBehaviors.push(
      async () => {
        throw new Error("first session close failed");
      },
      async () => {
        await slowCloseReleased;
        slowCloseFinished = true;
        throw new Error("second session close failed");
      },
    );

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transports = [0, 1].map(
      () => new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${owner.port}/mcp`),
      ),
    );
    const clients = [0, 1].map(
      (index) => new Client({
        name: `shutdown-client-${index}`,
        version: "0.1.0",
      }),
    );

    try {
      await Promise.all(
        clients.map((client, index) => client.connect(transports[index])),
      );

      const firstClose = owner.close();
      expect(owner.close()).toBe(firstClose);
      await vi.waitFor(() => {
        expect(shutdownState.sessionCloseBehaviors).toHaveLength(0);
      });
      expect(slowCloseFinished).toBe(false);
      expect(shutdownState.runtimeClose).not.toHaveBeenCalled();
      await expect(clients[1].ping()).rejects.toThrow();

      releaseSlowClose();
      await expect(firstClose).rejects.toMatchObject({
        name: "AggregateError",
        errors: [
          expect.objectContaining({
            message: "first session close failed",
          }),
          expect.objectContaining({
            message: "second session close failed",
          }),
          expect.objectContaining({
            message: "runtime close failed",
          }),
        ],
      });
      expect(slowCloseFinished).toBe(true);
      expect(shutdownState.runtimeClose).toHaveBeenCalledOnce();
    } finally {
      releaseSlowClose();
      await Promise.all(
        clients.map((client) => client.close().catch(() => undefined)),
      );
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
    }
  });

  it("preserves initialization and session cleanup failures", async () => {
    const connectError = new Error("session connect failed");
    const closeError = new Error("session cleanup failed");
    shutdownState.runtimeClose.mockResolvedValue();
    shutdownState.sessionConnectErrors.push(connectError);
    shutdownState.sessionCloseBehaviors.push(async () => {
      throw closeError;
    });

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const client = new Client({
      name: "failed-initialization-client",
      version: "0.1.0",
    });

    try {
      await expect(client.connect(transport)).rejects.toThrow();
      await vi.waitFor(() => {
        expect(shutdownState.logError).toHaveBeenCalledWith(
          "Streamable HTTP request failed",
          expect.objectContaining({
            name: "AggregateError",
            errors: [connectError, closeError],
          }),
        );
      });
    } finally {
      await client.close().catch(() => undefined);
      await owner.close();
      shutdownState.runtimeClose.mockReset();
      shutdownState.sessionCloseBehaviors.length = 0;
      shutdownState.sessionConnectErrors.length = 0;
      shutdownState.logError.mockReset();
    }
  });
});
