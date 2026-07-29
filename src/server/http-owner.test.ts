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
  it("initializes, lists tools, and performs a real lookup", async () => {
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

    const { startGlobalHttpOwner } = await import("./http-owner.js");
    const owner = await startGlobalHttpOwner({ port: 0 });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${owner.port}/mcp`),
    );
    const client = new Client({
      name: "native-owner-tracer",
      version: "0.1.0",
    });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.some((tool) => tool.name === "lookup")).toBe(true);

      const result = await client.callTool({
        name: "lookup",
        arguments: { repo: "fixture", symbol: "tracerAdd" },
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("tracerAdd");
    } finally {
      await transport.terminateSession();
      await client.close();
      await owner.close();
      global.fetch = originalFetch;
      delete process.env.SVERKLO_EMBEDDING_PROVIDER;
      delete process.env.SVERKLO_OPENAI_API_KEY;
    }
  }, 30_000);
});
