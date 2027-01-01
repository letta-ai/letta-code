import { describe, expect, test } from "bun:test";
import { type McpSubcommandDependencies, runMcpSubcommand } from "./mcp";

describe("MCP server details", () => {
  test("list and get expose the same server description and keep configuration redacted", async () => {
    const stdout: string[] = [];
    const deps: McpSubcommandDependencies = {
      env: { AGENT_ID: "agent-example" },
      initializeSettings: async () => {},
      isServerMcpAvailable: () => true,
      getLocalServers: () => [],
      getClient: async () => ({
        get: async () => [
          {
            id: "docs-id",
            server_name: "docs",
            mcp_server_type: "streamable_http",
            server_url: "https://example.com/mcp?token=private",
            description: "Shared\nAPI key",
          },
        ],
        post: async () => [],
      }),
      stdout: (message) => stdout.push(message),
    };
    expect(await runMcpSubcommand(["list"], deps)).toBe(0);
    expect(await runMcpSubcommand(["get", "docs"], deps)).toBe(0);
    const summary = {
      name: "docs",
      transport: "streamable_http",
      description: "Shared API key",
    };
    expect(JSON.parse(stdout[0] ?? "")).toEqual([summary]);
    expect(JSON.parse(stdout[1] ?? "")).toEqual({
      ...summary,
      url: "https://example.com/mcp?token=%5BREDACTED%5D",
      headers: {},
    });
  });

  test("redacts HTTP headers and sensitive URL parameters", async () => {
    const stdout: string[] = [];
    const deps: McpSubcommandDependencies = {
      env: { AGENT_ID: "agent-local" },
      initializeSettings: async () => {},
      isServerMcpAvailable: () => false,
      getLocalServers: () => [
        {
          name: "private",
          transport: "http",
          url: "https://mcp.example.com/mcp?token=secret&tenant=letta",
          headers: { Authorization: "Bearer secret", "X-Tenant": "letta" },
        },
      ],
      stdout: (message) => stdout.push(message),
    };

    expect(await runMcpSubcommand(["get", "private"], deps)).toBe(0);
    expect(JSON.parse(stdout[0] ?? "{}")).toEqual({
      name: "private",
      transport: "streamable_http",
      url: "https://mcp.example.com/mcp?token=%5BREDACTED%5D&tenant=letta",
      headers: {
        Authorization: "[REDACTED]",
        "X-Tenant": "[REDACTED]",
      },
    });
  });

  test("redacts sensitive stdio args and auth-named URL parameters", async () => {
    const stdout: string[] = [];
    const deps: McpSubcommandDependencies = {
      env: { AGENT_ID: "agent-local" },
      initializeSettings: async () => {},
      isServerMcpAvailable: () => false,
      getLocalServers: () => [
        {
          name: "argsecret",
          transport: "stdio",
          command: "npx",
          args: [
            "-y",
            "some-server",
            "--token",
            "sk-secret",
            "--api-key=sk-inline",
            "--verbose",
          ],
        },
        {
          name: "authparam",
          transport: "http",
          url: "https://mcp.example.com/mcp?auth=xyz&tenant=letta",
        },
      ],
      stdout: (message) => stdout.push(message),
    };

    expect(await runMcpSubcommand(["get", "argsecret"], deps)).toBe(0);
    const details = JSON.parse(stdout[0] ?? "{}");
    expect(details.args).toEqual([
      "-y",
      "some-server",
      "--token",
      "[REDACTED]",
      "--api-key=[REDACTED]",
      "--verbose",
    ]);

    expect(await runMcpSubcommand(["get", "authparam"], deps)).toBe(0);
    expect(JSON.parse(stdout[1] ?? "{}").url).toBe(
      "https://mcp.example.com/mcp?auth=%5BREDACTED%5D&tenant=letta",
    );
  });
});
