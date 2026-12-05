import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaudeStreamArgs } from "./claude-stream-session";
import {
  cloudToolsConfigArgs,
  discoverCloudToolsConfig,
  nativeCloudToolsConfig,
} from "./cloud-tools-config";

test("launch config uses cloud's name and no tool definitions or credential arguments", async () => {
  const config = await discoverCloudToolsConfig(
    {
      LETTA_CODE_BIN: "/opt/letta",
      LETTA_API_KEY: "secret-key",
      LETTA_MCP_SUBPROCESS_BROKER_KEY: "opaque-local-key",
      LETTA_MCP_SUBPROCESS_BROKER_SOCKET: "/tmp/local.sock",
    },
    {
      get: async () => null,
      post: async () => ({
        serverName: "example-agent",
        instructions: "Cloud instructions",
        tools: [{ name: "future_tool", inputSchema: { type: "object" } }],
      }),
    },
  );
  expect(config).toMatchObject({
    name: "example-agent",
    command: "/opt/letta",
    args: ["mcp", "serve"],
  });
  expect(config?.env?.LETTA_MCP_SUBPROCESS_BROKER_KEY).toBe("opaque-local-key");
  const native = nativeCloudToolsConfig(config);
  expect(native).toMatchObject({
    "example-agent": { command: "/opt/letta", args: ["mcp", "serve"] },
  });
  const args = await cloudToolsConfigArgs(config, {});
  expect(args.join(" ")).toContain("LETTA_MCP_SUBPROCESS_BROKER_KEY");
  const claudeArgs = buildClaudeStreamArgs({ mcpServers: native });
  expect(
    JSON.parse(claudeArgs[claudeArgs.indexOf("--mcp-config") + 1] ?? "{}"),
  ).toEqual({ mcpServers: native });
  for (const value of ["secret-key", "opaque-local-key", "future_tool"]) {
    expect(JSON.stringify([...args, ...claudeArgs])).not.toContain(value);
  }
});

test("builds bare MCP override keys only for safe server names", async () => {
  const config = {
    name: "example-agent_2",
    transport: "stdio" as const,
    command: "/opt/letta",
    args: ["mcp", "serve"],
  };
  const keys = (await cloudToolsConfigArgs(config, {}))
    .filter((arg) => arg !== "-c")
    .map((arg) => arg.split("=", 1)[0]);
  expect(keys).toEqual([
    "mcp_servers.example-agent_2.command",
    "mcp_servers.example-agent_2.args",
    "mcp_servers.example-agent_2.env_vars",
  ]);
  for (const name of ['"example-agent"', "nested.server", "server=value"]) {
    expect(await cloudToolsConfigArgs({ ...config, name })).toEqual([]);
  }
});

test.each([
  ["missing config", undefined, "example"],
  [
    "unrelated server",
    '[mcp_servers.other]\nurl = "https://example.com"',
    "example",
  ],
  ["commented header", "# [mcp_servers.example]", "example"],
  [
    "header in a multiline string",
    "notes = '''\n[mcp_servers.example]\n'''",
    "example",
  ],
  ["malformed quoted key", String.raw`[mcp_servers."exa\mple"]`, "example"],
  [
    "HTTP server",
    '[mcp_servers.example]\nurl = "https://example.com"',
    "example-subagent",
  ],
  [
    "occupied suffix",
    "[mcp_servers.example]\n[mcp_servers.example-subagent]",
    "example-subagent-2",
  ],
  [
    "quoted header",
    '[mcp_servers."example"] # existing server',
    "example-subagent",
  ],
  [
    "escaped quoted header",
    String.raw`[mcp_servers."ex\u0061mple"]`,
    "example-subagent",
  ],
  ["literal quoted header", "[mcp_servers.'example']", "example-subagent"],
  ["nested table", "[mcp_servers.example.http_headers]", "example-subagent"],
  [
    "dotted key",
    'mcp_servers . "example" . url = "https://example.com"',
    "example-subagent",
  ],
  [
    "dotted key within MCP table",
    '[mcp_servers]\nexample.url = "https://example.com"',
    "example-subagent",
  ],
  [
    "unrelated dotted key",
    '[other]\nmcp_servers.example.url = "https://example.com"',
    "example",
  ],
])("uses the expected server name for %s", async (_label, toml, name) => {
  const home = mkdtempSync(join(tmpdir(), "cloud-tools-config-"));
  try {
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    if (toml !== undefined) writeFileSync(join(codexHome, "config.toml"), toml);
    const args = await cloudToolsConfigArgs(
      { name: "example", transport: "stdio", command: "/opt/letta" },
      { HOME: home },
    );
    expect(
      args.filter((arg) => arg !== "-c").map((arg) => arg.split("=", 1)[0]),
    ).toEqual([
      `mcp_servers.${name}.command`,
      `mcp_servers.${name}.args`,
      `mcp_servers.${name}.env_vars`,
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("uses CODEX_HOME in preference to the default configuration directory", async () => {
  const home = mkdtempSync(join(tmpdir(), "cloud-tools-config-"));
  try {
    const codexHome = join(home, "custom");
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "config.toml"), "[mcp_servers.example]");
    expect(
      await cloudToolsConfigArgs(
        { name: "example", transport: "stdio", command: "/opt/letta" },
        { HOME: home, CODEX_HOME: codexHome },
      ),
    ).toContain('mcp_servers.example-subagent.command="/opt/letta"');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("does not configure a server for denied discovery or an invalid cloud name", async () => {
  for (const response of [
    null,
    { serverName: "unsafe.name", instructions: "x", tools: [] },
  ]) {
    expect(
      await discoverCloudToolsConfig(
        {},
        { get: async () => null, post: async () => response },
      ),
    ).toBeNull();
  }
});

test("falls back when cloud tool discovery never responds", async () => {
  expect(
    await discoverCloudToolsConfig(
      {},
      { get: async () => null, post: () => new Promise(() => {}) },
    ),
  ).toBeNull();
}, 6_000);
