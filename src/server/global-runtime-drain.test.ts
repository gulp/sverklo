import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const runtimeState = vi.hoisted(() => ({
  poolClose: vi.fn(async () => undefined),
  handleLookup: vi.fn<() => Promise<string>>(),
}));

vi.mock("../registry/indexer-pool.js", () => ({
  IndexerPool: class {
    close = runtimeState.poolClose;
    getIndexer = () => ({
      rootPath: "/repo",
      handleStore: {
        create: () => ({ id: "test-handle" }),
      },
    });
    waitForIndex = async () => undefined;
  },
}));

vi.mock("../registry/registry.js", () => ({
  getRegistry: () => ({
    fixture: {
      name: "fixture",
      path: "/repo",
      lastIndexed: new Date(0).toISOString(),
    },
  }),
}));

vi.mock("./tools/lookup.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./tools/lookup.js")>();
  return {
    ...original,
    handleLookup: () => runtimeState.handleLookup(),
  };
});

async function connectSession() {
  const { createGlobalRuntime, createGlobalSession } =
    await import("./mcp-server.js");
  const runtime = createGlobalRuntime();
  const session = await createGlobalSession(runtime);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({
    name: "runtime-drain-test",
    version: "0.1.0",
  });
  await session.server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, runtime, session };
}

describe("global runtime operation drain", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("waits for an active tool handler before closing the pool", async () => {
    let entered!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtimeState.handleLookup.mockImplementation(async () => {
      entered();
      await handlerReleased;
      return "lookup complete";
    });

    const { client, runtime, session } = await connectSession();
    try {
      const call = client.callTool({
        name: "lookup",
        arguments: { repo: "fixture", symbol: "subject" },
      });
      await handlerEntered;

      const close = runtime.close();
      expect(runtimeState.poolClose).not.toHaveBeenCalled();

      release();
      const result = await call;
      expect(result.isError).not.toBe(true);
      await close;
      expect(runtimeState.poolClose).toHaveBeenCalledOnce();

      await expect(
        client.callTool({
          name: "lookup",
          arguments: { repo: "fixture", symbol: "subject" },
        }),
      ).rejects.toThrow("Global runtime is closing");
    } finally {
      release();
      await client.close();
      await session.close();
      await runtime.close();
    }
  });

  it("releases failed tool handlers so shutdown completes", async () => {
    const error = new Error("lookup failed");
    runtimeState.handleLookup.mockRejectedValue(error);

    const { client, runtime, session } = await connectSession();
    try {
      const result = await client.callTool({
        name: "lookup",
        arguments: { repo: "fixture", symbol: "subject" },
      });
      expect(result).toMatchObject({ isError: true });

      await runtime.close();
      expect(runtimeState.poolClose).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await session.close();
      await runtime.close();
    }
  });
});
