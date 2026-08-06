/**
 * End-to-end differential proof for repo@worktree (sverklo-c66.5).
 *
 * Drives a real git fixture + real Indexer over Streamable HTTP with
 * `?repo=` affinity. Asserts answers come from the selected tree only —
 * including the parentOnlySymbol-absent-on-worktree step that catches
 * silent parent fallback / union indexes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RESOURCE_CONFIG_DEFAULTS } from "../utils/resource-config.js";
import { lookupTool } from "../server/tools/lookup.js";
import { handleLookup } from "../server/tools/lookup.js";
import {
  SharedTransportRuntime,
  listenStreamableHttp,
} from "../server/transport-runtime.js";
import {
  BRANCH_ONLY_SYMBOL,
  PARENT_ONLY_SYMBOL,
  WORKTREE_BRANCH,
  createWorktreeDifferentialFixture,
  type WorktreeFixture,
} from "./worktree-fixture.js";

const iso = vi.hoisted(() => {
  const { mkdtempSync, existsSync, readFileSync } =
    require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const home = mkdtempSync(join(tmpdir(), "sverklo-c665-home-"));
  const reg = join(
    process.env.HOME ?? join(tmpdir(), "no-home"),
    ".sverklo",
    "registry.json",
  );
  return {
    home,
    registryPath: reg,
    registryBefore: existsSync(reg) ? readFileSync(reg, "utf8") : null,
  };
});

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => iso.home,
  };
});

const { registerRepo, getRegistry } = await import("./registry.js");
const { IndexerPool } = await import("./indexer-pool.js");
const { clearWorktreeListCache } = await import("./worktree.js");

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): string {
  const block = result.content.find((c) => c.type === "text");
  return block && "text" in block ? String(block.text) : "";
}

async function connect(url: string): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: "c66.5-e2e", version: "0.0.0" });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close();
      await transport.close();
    },
  };
}

describe("worktree differential over HTTP (sverklo-c66.5)", () => {
  let fixture: WorktreeFixture;
  let pool: InstanceType<typeof IndexerPool>;
  let http: Awaited<ReturnType<typeof listenStreamableHttp>> | null = null;

  beforeEach(() => {
    clearWorktreeListCache();
    fixture = createWorktreeDifferentialFixture({ prefix: "sverklo-c665-" });
    registerRepo("fixture", fixture.mainPath);
    pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      // Avoid chokidar FDs in the e2e harness; pathExists covers liveness.
      createWatcher: () => null,
    });
  });

  afterEach(async () => {
    if (http) await http.close().catch(() => undefined);
    http = null;
    pool.close();
    clearWorktreeListCache();
    fixture.destroy();
    // Wipe isolated index dirs so concurrent-first-touch assertions stay local.
    rmSync(join(iso.home, ".sverklo"), { recursive: true, force: true });
    expect(Object.keys(getRegistry()).length).toBeLessThanOrEqual(0);
  });

  afterEach(() => {
    const after = existsSync(iso.registryPath)
      ? readFileSync(iso.registryPath, "utf8")
      : null;
    expect(after).toBe(iso.registryBefore);
  });

  async function warmBothTrees(): Promise<void> {
    const { requireRepoTargetWithPolicy } = await import("./worktree-policy.js");
    const bare = requireRepoTargetWithPolicy("fixture")!;
    const wt = requireRepoTargetWithPolicy(`fixture@${WORKTREE_BRANCH}`)!;
    await pool.withIndexer(bare, async () => undefined);
    await pool.waitForIndex(bare);
    await pool.withIndexer(wt, async () => undefined);
    await pool.waitForIndex(wt);
  }

  async function startOwner(): Promise<string> {
    await warmBothTrees();
    const { requireRepoTargetWithPolicy } = await import("./worktree-policy.js");
    const runtime = new SharedTransportRuntime({
      pool,
      tools: [
        {
          name: lookupTool.name,
          description: lookupTool.description,
          inputSchema: lookupTool.inputSchema as Record<string, unknown>,
        },
      ],
      handlers: {
        lookup: async ({ args, indexer }) => {
          const raw = typeof args.repo === "string" ? args.repo : undefined;
          const target = requireRepoTargetWithPolicy(raw);
          await pool.waitForIndex(target);
          return handleLookup(indexer, args);
        },
      },
    });
    http = await listenStreamableHttp(runtime);
    return http.url;
  }

  it(
    "six-step differential: bare vs worktree answers from the correct tree only",
    async () => {
      const baseUrl = await startOwner();
      const bare = await connect(`${baseUrl}?repo=fixture`);
      const wt = await connect(
        `${baseUrl}?repo=${encodeURIComponent(`fixture@${WORKTREE_BRANCH}`)}`,
      );

      try {
        const bareSel = "fixture";
        const wtSel = `fixture@${WORKTREE_BRANCH}`;

        // Step 4: branch-only symbol not found via bare parent.
        const bareBranch = await bare.client.callTool({
          name: "lookup",
          arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: bareSel },
        });
        expect(bareBranch.isError).not.toBe(true);
        expect(textOf(bareBranch)).toMatch(/no results found/i);
        expect(textOf(bareBranch)).not.toMatch(
          new RegExp(`export const ${BRANCH_ONLY_SYMBOL}`),
        );

        // Step 5: branch-only found via worktree selector, at worktree path.
        const wtBranch = await wt.client.callTool({
          name: "lookup",
          arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: wtSel },
        });
        expect(wtBranch.isError).not.toBe(true);
        const wtBranchText = textOf(wtBranch);
        expect(wtBranchText).toContain(BRANCH_ONLY_SYMBOL);
        expect(wtBranchText).toContain("branch.ts");
        expect(wtBranchText).not.toContain(fixture.mainPath);

        // Step 6: parent-only absent on worktree (catches union / fallback).
        const wtParent = await wt.client.callTool({
          name: "lookup",
          arguments: { symbol: PARENT_ONLY_SYMBOL, repo: wtSel },
        });
        expect(wtParent.isError).not.toBe(true);
        expect(textOf(wtParent)).toMatch(/no results found/i);

        // Parent still answers parent-only on the bare selector.
        const bareParent = await bare.client.callTool({
          name: "lookup",
          arguments: { symbol: PARENT_ONLY_SYMBOL, repo: bareSel },
        });
        expect(bareParent.isError).not.toBe(true);
        expect(textOf(bareParent)).toContain(PARENT_ONLY_SYMBOL);
        expect(textOf(bareParent)).toContain("parent.ts");
      } finally {
        await bare.close();
        await wt.close();
      }
    },
    120_000,
  );

  it(
    "interleaved parent and worktree sessions keep their own answers",
    async () => {
      const baseUrl = await startOwner();
      const bare = await connect(`${baseUrl}?repo=fixture`);
      const wt = await connect(
        `${baseUrl}?repo=${encodeURIComponent(`fixture@${WORKTREE_BRANCH}`)}`,
      );

      try {
        const bareSel = "fixture";
        const wtSel = `fixture@${WORKTREE_BRANCH}`;
        const results = await Promise.all([
          bare.client.callTool({
            name: "lookup",
            arguments: { symbol: PARENT_ONLY_SYMBOL, repo: bareSel },
          }),
          wt.client.callTool({
            name: "lookup",
            arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: wtSel },
          }),
          bare.client.callTool({
            name: "lookup",
            arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: bareSel },
          }),
          wt.client.callTool({
            name: "lookup",
            arguments: { symbol: PARENT_ONLY_SYMBOL, repo: wtSel },
          }),
        ]);

        expect(textOf(results[0])).toContain(PARENT_ONLY_SYMBOL);
        expect(textOf(results[1])).toContain(BRANCH_ONLY_SYMBOL);
        expect(textOf(results[2])).toMatch(/no results found/i);
        expect(textOf(results[3])).toMatch(/no results found/i);
      } finally {
        await bare.close();
        await wt.close();
      }
    },
    120_000,
  );

  it(
    "concurrent first-touch of the same worktree creates one index directory",
    async () => {
      // Do not warm — this test is about first-touch race.
      const runtime = new SharedTransportRuntime({
        pool,
        tools: [
          {
            name: lookupTool.name,
            description: lookupTool.description,
            inputSchema: lookupTool.inputSchema as Record<string, unknown>,
          },
        ],
        handlers: {
          lookup: async ({ args, indexer }) => {
            const { requireRepoTargetWithPolicy } = await import(
              "./worktree-policy.js"
            );
            const raw = typeof args.repo === "string" ? args.repo : undefined;
            const target = requireRepoTargetWithPolicy(raw);
            await pool.waitForIndex(target);
            return handleLookup(indexer, args);
          },
        },
      });
      http = await listenStreamableHttp(runtime);
      const baseUrl = http.url;
      const wtSel = `fixture@${WORKTREE_BRANCH}`;
      const selector = encodeURIComponent(wtSel);
      const a = await connect(`${baseUrl}?repo=${selector}`);
      const b = await connect(`${baseUrl}?repo=${selector}`);

      try {
        await Promise.all([
          a.client.callTool({
            name: "lookup",
            arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: wtSel },
          }),
          b.client.callTool({
            name: "lookup",
            arguments: { symbol: BRANCH_ONLY_SYMBOL, repo: wtSel },
          }),
        ]).then(async ([ra, rb]) => {
          expect(textOf(ra)).toContain(BRANCH_ONLY_SYMBOL);
          expect(textOf(rb)).toContain(BRANCH_ONLY_SYMBOL);
        });

        expect(pool.residentCount()).toBe(1);
        const sverkloRoot = join(iso.home, ".sverklo");
        const indexDirs = existsSync(sverkloRoot)
          ? readdirSync(sverkloRoot).filter((name) => name.includes("-"))
          : [];
        const dataDirs = indexDirs.filter((name) =>
          existsSync(join(sverkloRoot, name, "index.db")),
        );
        expect(dataDirs).toHaveLength(1);
      } finally {
        await a.close();
        await b.close();
      }
    },
    120_000,
  );

  it("rejects unknown worktree on the initialization URL with HTTP 400", async () => {
    const baseUrl = await startOwner();
    const res = await fetch(`${baseUrl}?repo=fixture@does-not-exist`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "c66.5", version: "0" },
        },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/Unknown worktree/i);
  });
});
