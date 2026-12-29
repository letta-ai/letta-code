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

test.each(["call", "schema"])(
  "MCP %s ranks close tool names and pairs them with required inputs on a miss",
  async (action) => {
    const errors: string[] = [];
    const tools = [
      { name: "get_account", required: ["accountId"] },
      { name: "get_orders", required: ["customerId"] },
      { name: "getOrder", required: ["storeId", "orderId"] },
    ];

    const status = await runMcpSubcommand(
      [action, "mcp__shop__get-ordr", "--agent", "agent-example"],
      {
        initializeSettings: async () => {},
        isServerMcpAvailable: () => true,
        getLocalServers: () => [],
        getClient: async () => ({
          get: async (path) =>
            path.endsWith("/tools")
              ? tools.map(({ name, required }) => ({
                  id: name,
                  name,
                  json_schema: {
                    parameters: { required, properties: { optional: {} } },
                  },
                }))
              : [{ id: "shop-id", server_name: "shop" }],
          post: async () => {
            throw new Error("Unexpected tool call");
          },
        }),
        stderr: (message) => errors.push(message),
      },
    );

    expect(status).toBe(1);
    const { code, hint } = JSON.parse(errors.join("")).error;
    expect(code).toBe("tool_not_found");
    expect(hint).toMatch(
      /mcp__shop__getOrder.*storeId.*orderId.*mcp__shop__get_orders.*customerId/s,
    );
    expect(hint).not.toMatch(/get_account|accountId|optional/);
  },
);

test("an unknown MCP server still offers discovery without opening other servers", async () => {
  const errors: string[] = [];
  const status = await runMcpSubcommand(
    ["call", "mcp__missing__lookup", "--agent", "agent-example"],
    {
      initializeSettings: async () => {},
      isServerMcpAvailable: () => false,
      getLocalServers: () => [
        { name: "other", transport: "stdio", command: "other" },
      ],
      connectLocalServer: async () => {
        throw new Error("Unexpected connection");
      },
      stderr: (message) => errors.push(message),
    },
  );
  expect(status).toBe(1);
  const { code, hint } = JSON.parse(errors.join("")).error;
  expect(code).toBe("tool_not_found");
  expect(hint).toContain("letta mcp search");
  expect(hint).toContain("letta mcp schema");
});
