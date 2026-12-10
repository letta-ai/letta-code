import { expect, test } from "bun:test";
import { runMcpSubcommand } from "./mcp";

test.each(["hybrid", "vector"])(
  "MCP search discovers local servers once and keeps collision aliases (%s)",
  async (mode) => {
    let discoveryCalls = 0;
    const output: string[] = [];
    const inputSchema = { type: "object" as const };
    const tool = { name: "lookup", inputSchema };

    expect(
      await runMcpSubcommand(["search", "lookup", "--mode", mode], {
        env: { AGENT_ID: "agent-example" },
        initializeSettings: async () => {},
        isServerMcpAvailable: () => true,
        isHostedLettaCloud: () => false,
        getLocalServers: () => {
          discoveryCalls++;
          return [{ name: "example", transport: "stdio", command: "example" }];
        },
        getClient: async () => ({
          get: async (path) =>
            path.endsWith("/tools")
              ? [{ id: "lookup-id", name: "lookup" }]
              : [{ id: "example-id", server_name: "example" }],
          post: async () => [
            {
              tool: { id: "lookup-id", json_schema: { name: "lookup" } },
              combined_score: 1,
            },
          ],
        }),
        connectLocalServer: async () => ({
          name: "example",
          tools: [tool],
          callTool: async () => ({ content: [] }),
          close: async () => {},
        }),
        stdout: (message) => output.push(message),
      }),
    ).toBe(0);

    expect(discoveryCalls).toBe(1);
    expect(
      JSON.parse(output.join(""))
        .map(({ tool }: { tool: { name: string } }) => tool.name)
        .sort(),
    ).toEqual(
      mode === "hybrid"
        ? ["mcp__example_2__lookup", "mcp__example__lookup"]
        : ["mcp__example__lookup"],
    );
  },
);
