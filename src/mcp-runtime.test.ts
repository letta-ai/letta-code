import { afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  closeClientMcpServers,
  getClientMcpServerStates,
  replaceClientMcpServers,
} from "@/mcp-runtime";

const EVERYTHING_SERVER = fileURLToPath(
  new URL(
    "./dist/index.js",
    import.meta.resolve("@modelcontextprotocol/server-everything/package.json"),
  ),
);

afterEach(async () => {
  await closeClientMcpServers();
});

describe("client-local MCP runtime", () => {
  test("replaces MCP connections when the selected agent changes", async () => {
    await replaceClientMcpServers("agent-a", [
      {
        name: "everything",
        transport: "stdio",
        command: process.execPath,
        args: [EVERYTHING_SERVER],
      },
    ]);
    expect(getClientMcpServerStates("agent-a")).toHaveLength(1);

    await replaceClientMcpServers("agent-b", []);
    expect(getClientMcpServerStates("agent-a")).toHaveLength(0);
    expect(getClientMcpServerStates("agent-b")).toHaveLength(0);
  });
});
