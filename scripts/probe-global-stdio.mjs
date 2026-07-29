import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const home = mkdtempSync(join(tmpdir(), "sverklo-global-stdio-"));
const modelDir = join(home, ".sverklo", "models");
mkdirSync(modelDir, { recursive: true });
writeFileSync(join(modelDir, "model.onnx"), "");
writeFileSync(join(modelDir, "tokenizer.json"), "{}");
writeFileSync(
  join(home, ".sverklo", "registry.json"),
  JSON.stringify({ repos: {} }),
);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/bin/sverklo.js", "--global"],
  cwd: process.cwd(),
  env: {
    ...process.env,
    HOME: home,
    SVERKLO_DISABLE_HINTS: "1",
    SVERKLO_TELEMETRY: "0",
  },
  stderr: "pipe",
});
const client = new Client({
  name: "global-stdio-compatibility-probe",
  version: "0.1.0",
});

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  if (!tools.some((tool) => tool.name === "list_repos")) {
    throw new Error("global stdio server did not advertise list_repos");
  }
  process.stdout.write(
    JSON.stringify({
      initialized: true,
      listTools: true,
      listReposAdvertised: true,
    }) + "\n",
  );
} finally {
  try {
    await client.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
