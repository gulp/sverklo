import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { inspect } from "node:util";

const DEFAULT_URL = "http://127.0.0.1:8713/mcp";
const PROTOCOL_VERSION = "2025-06-18";

const usage = `Usage: node scripts/probe-global-http.mjs

Environment:
  SVERKLO_HTTP_URL                Owner endpoint (default: ${DEFAULT_URL})
  SVERKLO_PROBE_REPO              Primary registered repo; optional only when
                                  the owner has exactly one registered repo
  SVERKLO_PROBE_SYMBOL            Known symbol in the primary repo (required)
  SVERKLO_PROBE_SECOND_REPO       Optional repo for explicit override proof
  SVERKLO_PROBE_SECOND_SYMBOL     Known symbol in the second repo; required
                                  with SVERKLO_PROBE_SECOND_REPO
  SVERKLO_PROBE_WORKTREE          Optional repo@worktree selector for the
                                  differential phase (sverklo-c66.5)
  SVERKLO_PROBE_WORKTREE_SYMBOL   Symbol that exists only in that worktree;
                                  required with SVERKLO_PROBE_WORKTREE
`;

function requireInput(value, name) {
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function contentText(result) {
  return JSON.stringify(result.content);
}

function assertToolResult(result, expected, phase) {
  if (result.isError === true) {
    throw new Error(`${phase} returned an MCP tool error`);
  }
  if (!contentText(result).includes(expected)) {
    throw new Error(`${phase} did not identify ${JSON.stringify(expected)}`);
  }
}

function assertToolAbsent(result, unexpected, phase) {
  if (result.isError === true) {
    throw new Error(`${phase} returned an MCP tool error`);
  }
  const text = contentText(result);
  if (!/no results found/i.test(text)) {
    throw new Error(
      `${phase} expected "No results found" for ${JSON.stringify(unexpected)}, got: ${text.slice(0, 200)}`,
    );
  }
}

function endpointForRepo(baseUrl, repo) {
  const endpoint = new URL(baseUrl);
  if (repo !== undefined) endpoint.searchParams.set("repo", repo);
  return endpoint;
}

function createConnection(name, endpoint) {
  const transport = new StreamableHTTPClientTransport(endpoint);
  const client = new Client({ name, version: "0.1.0" });
  return { client, transport };
}

async function closeConnection(connection, terminate) {
  const errors = [];
  if (terminate && connection.transport.sessionId !== undefined) {
    try {
      await connection.transport.terminateSession();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await connection.client.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "MCP client cleanup failed");
  }
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(usage);
    return;
  }

  const baseUrl = process.env.SVERKLO_HTTP_URL ?? DEFAULT_URL;
  const primaryRepo =
    process.env.SVERKLO_PROBE_REPO === undefined
      ? undefined
      : requireInput(
          process.env.SVERKLO_PROBE_REPO,
          "SVERKLO_PROBE_REPO",
        );
  const primarySymbol = requireInput(
    process.env.SVERKLO_PROBE_SYMBOL,
    "SVERKLO_PROBE_SYMBOL",
  );
  const secondRepo =
    process.env.SVERKLO_PROBE_SECOND_REPO === undefined
      ? undefined
      : requireInput(
          process.env.SVERKLO_PROBE_SECOND_REPO,
          "SVERKLO_PROBE_SECOND_REPO",
        );
  const secondSymbol =
    process.env.SVERKLO_PROBE_SECOND_SYMBOL === undefined
      ? undefined
      : requireInput(
          process.env.SVERKLO_PROBE_SECOND_SYMBOL,
          "SVERKLO_PROBE_SECOND_SYMBOL",
        );
  if (secondRepo !== undefined && secondSymbol === undefined) {
    throw new Error(
      "SVERKLO_PROBE_SECOND_SYMBOL is required when SVERKLO_PROBE_SECOND_REPO is set",
    );
  }
  if (secondSymbol !== undefined && secondRepo === undefined) {
    throw new Error(
      "SVERKLO_PROBE_SECOND_REPO is required when SVERKLO_PROBE_SECOND_SYMBOL is set",
    );
  }

  const worktreeSelector =
    process.env.SVERKLO_PROBE_WORKTREE === undefined
      ? undefined
      : requireInput(
          process.env.SVERKLO_PROBE_WORKTREE,
          "SVERKLO_PROBE_WORKTREE",
        );
  const worktreeSymbol =
    process.env.SVERKLO_PROBE_WORKTREE_SYMBOL === undefined
      ? undefined
      : requireInput(
          process.env.SVERKLO_PROBE_WORKTREE_SYMBOL,
          "SVERKLO_PROBE_WORKTREE_SYMBOL",
        );
  if (worktreeSelector !== undefined && worktreeSymbol === undefined) {
    throw new Error(
      "SVERKLO_PROBE_WORKTREE_SYMBOL is required when SVERKLO_PROBE_WORKTREE is set",
    );
  }
  if (worktreeSymbol !== undefined && worktreeSelector === undefined) {
    throw new Error(
      "SVERKLO_PROBE_WORKTREE is required when SVERKLO_PROBE_WORKTREE_SYMBOL is set",
    );
  }

  const endpoint = endpointForRepo(baseUrl, primaryRepo);
  const connectionA = createConnection("global-http-probe-a", endpoint);
  const connectionB = createConnection("global-http-probe-b", endpoint);
  let phase = "connect client A";
  let failure;
  let aClosed = false;

  try {
    await connectionA.client.connect(connectionA.transport);
    const sessionAId = connectionA.transport.sessionId;
    if (sessionAId === undefined) {
      throw new Error("owner did not establish a session for client A");
    }
    process.stdout.write("ok connect-a\n");

    phase = "list primary repository";
    const listed = await connectionA.client.callTool({
      name: "list_repos",
      arguments: {},
    });
    if (listed.isError === true) {
      throw new Error("list_repos returned an MCP tool error");
    }
    const listedText = contentText(listed);
    let effectivePrimaryRepo = primaryRepo;
    if (effectivePrimaryRepo === undefined) {
      const names = [
        ...listedText.matchAll(/"name"\s*:\s*"([^"]+)"/g),
      ].map((match) => match[1]);
      if (names.length !== 1) {
        throw new Error(
          `SVERKLO_PROBE_REPO is required when the owner has ${names.length} registered repositories`,
        );
      }
      effectivePrimaryRepo = names[0];
    }
    if (!listedText.includes(effectivePrimaryRepo)) {
      throw new Error(
        `list_repos did not include ${JSON.stringify(effectivePrimaryRepo)}`,
      );
    }
    process.stdout.write("ok list-repos\n");

    phase = "status through client A";
    assertToolResult(
      await connectionA.client.callTool({
        name: "status",
        arguments: {},
      }),
      effectivePrimaryRepo,
      phase,
    );
    process.stdout.write("ok status-a\n");

    phase = "lookup through client A";
    assertToolResult(
      await connectionA.client.callTool({
        name: "lookup",
        arguments: { symbol: primarySymbol },
      }),
      primarySymbol,
      phase,
    );
    process.stdout.write("ok lookup-a\n");

    phase = "connect client B";
    await connectionB.client.connect(connectionB.transport);
    process.stdout.write("ok connect-b\n");

    phase = "lookup through client B";
    assertToolResult(
      await connectionB.client.callTool({
        name: "lookup",
        arguments: { symbol: primarySymbol },
      }),
      primarySymbol,
      phase,
    );
    process.stdout.write("ok lookup-b\n");

    phase = "terminate client A";
    await connectionA.transport.terminateSession();
    await connectionA.client.close();
    aClosed = true;
    process.stdout.write("ok terminate-a\n");

    phase = "reject client A's expired session";
    const expiredResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-session-id": sessionAId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    if (expiredResponse.status !== 404) {
      throw new Error(
        `expired session returned HTTP ${expiredResponse.status}, expected 404`,
      );
    }
    process.stdout.write("ok expired-a-404\n");

    phase = "lookup through surviving client B";
    assertToolResult(
      await connectionB.client.callTool({
        name: "lookup",
        arguments: { symbol: primarySymbol },
      }),
      primarySymbol,
      phase,
    );
    process.stdout.write("ok surviving-b\n");

    if (secondRepo !== undefined && secondSymbol !== undefined) {
      phase = "cross-repository lookup through client B";
      assertToolResult(
        await connectionB.client.callTool({
          name: "lookup",
          arguments: { repo: secondRepo, symbol: secondSymbol },
        }),
        secondSymbol,
        phase,
      );
      process.stdout.write("ok cross-repo\n");
    }

    if (worktreeSelector !== undefined && worktreeSymbol !== undefined) {
      phase = "worktree differential: branch-only via worktree selector";
      const wtEndpoint = endpointForRepo(baseUrl, worktreeSelector);
      const wtConn = createConnection("global-http-probe-wt", wtEndpoint);
      try {
        await wtConn.client.connect(wtConn.transport);
        assertToolResult(
          await wtConn.client.callTool({
            name: "lookup",
            arguments: { symbol: worktreeSymbol },
          }),
          worktreeSymbol,
          phase,
        );
        process.stdout.write("ok worktree-lookup\n");

        phase = "worktree differential: branch-only absent on bare selector";
        assertToolAbsent(
          await connectionB.client.callTool({
            name: "lookup",
            arguments: { symbol: worktreeSymbol },
          }),
          worktreeSymbol,
          phase,
        );
        process.stdout.write("ok worktree-differential\n");
      } finally {
        await closeConnection(wtConn, true).catch(() => undefined);
      }
    }
  } catch (error) {
    failure = new Error(`Probe failed during "${phase}"`, { cause: error });
  }

  const cleanupErrors = [];
  if (!aClosed) {
    try {
      await closeConnection(connectionA, true);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    await closeConnection(connectionB, true);
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (failure !== undefined) cleanupErrors.unshift(failure);
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, "Probe and cleanup failed");
  }

  process.stdout.write("ok probe-complete\n");
}

main().catch((error) => {
  process.stderr.write(`${inspect(error, { depth: null })}\n`);
  process.exitCode = 1;
});
