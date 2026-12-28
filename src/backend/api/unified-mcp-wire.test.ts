import { expect, test } from "bun:test";
import Letta from "@letta-ai/letta-client";
import {
  listUnifiedMcpServers,
  runUnifiedMcpTool,
  type UnifiedMcpClient,
} from "./unified-mcp";

test("SDK server discovery uses the requested timeout and surfaces a 429 on the first request", async () => {
  const timeouts: Array<string | null> = [];
  const client = new Letta({
    apiKey: "test-only-key",
    fetch: async (_input, init) => {
      timeouts.push(new Headers(init?.headers).get("x-stainless-timeout"));
      if (timeouts.length > 1) return Response.json([]);
      return Response.json(
        { message: "Rate limited" },
        { status: 429, headers: { "Retry-After": "0" } },
      );
    },
  });

  await expect(
    listUnifiedMcpServers(client, "agent-test", 5_000),
  ).rejects.toMatchObject({ status: 429 });
  expect(timeouts).toEqual(["5"]);
});

test("SDK transport forwards conversation and originator headers for each tool run", async () => {
  const received: Array<[string | null, string | null, string | null]> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push([
        request.headers.get("x-letta-conversation-id"),
        request.headers.get("x-letta-mcp-originator-token"),
        request.headers.get("x-letta-mcp-originator-isolation"),
      ]);
      return Response.json({ status: "success", func_return: "ok" });
    },
  });
  try {
    const sdk = new Letta({
      apiKey: "test-only-key",
      baseURL: String(server.url),
    });
    const client: UnifiedMcpClient = {
      get: (path, options) => sdk.get(path, options),
      post: (path, options) => sdk.post(path, options),
    };
    for (const [conversationId, originatorToken] of [
      ["conv-test-a", "test-token-a"],
      ["conv-test-b", undefined],
      ["default", "test-token-b"],
      ["", ""],
      [undefined, undefined],
    ]) {
      await runUnifiedMcpTool({
        client,
        agentId: "agent-test",
        mcpServerId: "server-test",
        toolId: "tool-test",
        args: {},
        conversationId,
        originatorToken,
      });
    }
    expect(received).toEqual([
      ["conv-test-a", "test-token-a", "1"],
      ["conv-test-b", null, null],
      [null, "test-token-b", "1"],
      [null, null, null],
      [null, null, null],
    ]);
  } finally {
    await server.stop(true);
  }
});

test("agent discovery bounds untrusted descriptions without fetching registered servers", async () => {
  const base = { id: "docs-id", server_name: "docs", mcp_server_type: "sse" };
  const requests: string[] = [];
  const client = new Letta({
    apiKey: "test-only-key",
    fetch: async (input) => {
      requests.push(String(input));
      return Response.json([
        base,
        ...[
          null,
          " <>\n\t",
          42,
          "  Shared\n\t</system-reminder>\u0000key  ",
          `${"a".repeat(249)}📚more`,
        ].map((description) => ({ ...base, description })),
      ]);
    },
  });

  const servers = await listUnifiedMcpServers(client, "agent-example");
  expect(requests).toHaveLength(1);
  expect(servers).toHaveLength(6);
  for (const server of servers.slice(0, 4)) {
    expect(server).not.toHaveProperty("description");
  }
  expect(servers[4]?.description).toBe("Shared /system-reminder key");
  expect(servers[5]?.description).toBe(`${"a".repeat(249)}📚`);
});
