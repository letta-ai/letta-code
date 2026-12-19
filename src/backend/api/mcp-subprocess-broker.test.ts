import { expect, test } from "bun:test";
import { APIError } from "@letta-ai/letta-client";
import { listCloudTools } from "./cloud-tools";
import { createMcpSubprocessBroker } from "./mcp-subprocess-broker";
import {
  createMcpSubprocessBrokerClient,
  createMcpSubprocessToolCaller,
} from "./mcp-subprocess-client";

test("forwards the scoped conversation on tool runs by name and by path", async () => {
  const agentId = "agent-test";
  const runPath = `/v1/agents/${agentId}/mcp-servers/db-id/tools/query-id/run`;
  const searchPath = `/v1/agents/${agentId}/mcp-servers/tools/search`;
  let conversationId: string | undefined = "conv-first";
  let originatorToken: string | undefined = "originator-first";
  const broker = createMcpSubprocessBroker({
    agentId,
    catalogs: new Map(),
    getScope: () => ({ agentId, conversationId, originatorToken }),
    getClient: async () => ({
      get: async (path) =>
        path.endsWith("/tools")
          ? [{ id: "query-id", name: "query" }]
          : [{ id: "db-id", server_name: "db" }],
      post: async (path, options) => ({
        status: "success",
        func_return: { path, headers: options?.headers ?? null },
      }),
    }),
  });
  try {
    const call = createMcpSubprocessToolCaller(broker.env);
    const client = createMcpSubprocessBrokerClient(broker.env);
    if (!call || !client) throw new Error("Missing broker credentials");
    const request = {
      agentId,
      toolName: "mcp__db__query",
      args: {},
      hosted: true,
      inherit: false,
    };
    const originatorHeaders = {
      "x-letta-mcp-originator-token": "originator-first",
      "x-letta-mcp-originator-isolation": "1",
    };
    expect(await client.post(searchPath)).toEqual({
      status: "success",
      func_return: { path: searchPath, headers: originatorHeaders },
    });

    for (const [id, token, expectedHeaders] of [
      [
        "conv-first",
        "originator-first",
        { ...originatorHeaders, "x-letta-conversation-id": "conv-first" },
      ],
      ["conv-second", undefined, { "x-letta-conversation-id": "conv-second" }],
      ["default", undefined, null],
      ["", undefined, null],
      [undefined, undefined, null],
    ] as const) {
      conversationId = id;
      originatorToken = token;
      const result = { path: runPath, headers: expectedHeaders };
      expect(await call(request)).toEqual({
        status: "success",
        funcReturn: result,
      });
      expect(await client.post(runPath, { body: { args: {} } })).toEqual({
        status: "success",
        func_return: result,
      });
    }
  } finally {
    broker.close();
  }
});

test("shares cloud tool discovery across brokers within the same agent and token scope", async () => {
  const agentId = `agent-${crypto.randomUUID()}`;
  const requests: Array<string | undefined> = [];
  const catalog = { serverName: "example", instructions: "", tools: [] };
  const transient = [429, 500];
  async function withBroker(
    agentId: string,
    check: (
      discover: (token?: string) => ReturnType<typeof listCloudTools>,
    ) => Promise<void>,
  ) {
    let originatorToken: string | undefined;
    const broker = createMcpSubprocessBroker({
      agentId,
      getScope: () => ({ agentId, originatorToken }),
      getClient: async () => ({
        get: async () => null,
        post: async (_path, options) => {
          const token = options?.headers?.["x-letta-mcp-originator-token"];
          requests.push(token);
          if (!token)
            throw new APIError(403, undefined, "Access denied", undefined);
          if (token === "denied")
            throw Object.assign(new Error("Access denied"), { status: 403 });
          const status = token === "retry" ? transient.shift() : undefined;
          if (status)
            throw new APIError(status, undefined, undefined, undefined);
          return catalog;
        },
      }),
    });
    try {
      const client = createMcpSubprocessBrokerClient(broker.env);
      if (!client) throw new Error("Missing broker credentials");
      await check((token) => {
        originatorToken = token;
        return listCloudTools(client);
      });
    } finally {
      broker.close();
    }
  }

  await withBroker(agentId, async (discover) => {
    await expect(discover()).rejects.toThrow("Forbidden");
    await expect(discover()).rejects.toThrow("Forbidden");
  });
  await withBroker(agentId, async (discover) => {
    await expect(discover()).rejects.toThrow("Forbidden");
    expect(requests).toEqual([undefined]);
    expect(await discover("allowed-first")).toEqual(catalog);
    expect(await discover("allowed-first")).toEqual(catalog);
    await expect(discover("denied")).rejects.toThrow("Forbidden");
    await expect(discover("denied")).rejects.toThrow("Forbidden");
    expect(await discover("allowed-second")).toEqual(catalog);
  });
  await withBroker(agentId, async (discover) => {
    expect(await discover("allowed-second")).toEqual(catalog);
    await expect(discover("retry")).rejects.toThrow(
      "MCP broker request failed",
    );
    await expect(discover("retry")).rejects.toThrow(
      "MCP broker request failed",
    );
    expect(await discover("retry")).toEqual(catalog);
  });
  await withBroker(`${agentId}-other`, async (discover) => {
    await expect(discover()).rejects.toThrow("Forbidden");
  });
  expect(requests).toEqual([
    undefined,
    "allowed-first",
    "denied",
    "allowed-second",
    "retry",
    "retry",
    "retry",
    undefined,
  ]);
});

test("coalesces catalog loads per agent and originator and refreshes stale targets once", async () => {
  const firstTool = { id: "tool-1", name: "query" };
  let tools = [firstTool];
  let originatorToken = "token-first";
  let listRequests = 0;
  let toolListRequests = 0;
  const runRequests: string[] = [];
  let rejectAllRuns = false;
  const broker = createMcpSubprocessBroker({
    agentId: "agent-child",
    catalogs: new Map(),
    getAllowedAgentIds: async () => new Set(["agent-child", "agent-parent"]),
    getInheritedAgentId: async () => "agent-parent",
    getScope: () => ({ agentId: "agent-child", originatorToken }),
    getClient: async () => ({
      get: async (path) => {
        if (path.endsWith("/tools")) {
          toolListRequests++;
          return tools;
        }
        listRequests++;
        return [{ id: "server-id", server_name: "Test DB" }];
      },
      post: async (path, options) => {
        runRequests.push(path);
        if (
          rejectAllRuns ||
          !tools.some(({ id }) => path.endsWith(`/${id}/run`))
        ) {
          throw Object.assign(new Error("Tool not found"), { status: 404 });
        }
        return {
          status: "success",
          func_return: options?.headers?.["x-letta-mcp-originator-token"],
        };
      },
    }),
  });
  const call = createMcpSubprocessToolCaller(broker.env);
  if (!call) throw new Error("Missing broker credentials");
  const request = {
    agentId: "agent-child",
    toolName: "mcp__Test_DB__query",
    args: {},
    hosted: true,
    inherit: false,
  };
  const result = (token: string) => ({ status: "success", funcReturn: token });

  try {
    expect(await Promise.all([call(request), call(request)])).toEqual([
      result("token-first"),
      result("token-first"),
    ]);
    expect([listRequests, toolListRequests]).toEqual([1, 1]);

    const added = { id: "tool-2", name: "describe" };
    tools = [firstTool, added];
    expect(
      await call({ ...request, toolName: "mcp__Test_DB__describe" }),
    ).toEqual(result("token-first"));
    expect([listRequests, toolListRequests]).toEqual([2, 2]);

    tools = [{ ...firstTool, id: "tool-3" }, added];
    expect(await call(request)).toEqual(result("token-first"));
    expect(runRequests.slice(-2)).toEqual([
      "/v1/agents/agent-child/mcp-servers/server-id/tools/tool-1/run",
      "/v1/agents/agent-child/mcp-servers/server-id/tools/tool-3/run",
    ]);
    expect([listRequests, toolListRequests]).toEqual([3, 3]);

    originatorToken = "token-second";
    expect(await call(request)).toEqual(result("token-second"));
    expect(await call({ ...request, inherit: true })).toEqual(
      result("token-second"),
    );
    await expect(call({ ...request, agentId: "agent-other" })).rejects.toThrow(
      "Forbidden",
    );
    expect([listRequests, toolListRequests]).toEqual([5, 5]);

    const previousRuns = runRequests.length;
    rejectAllRuns = true;
    await expect(call(request)).rejects.toThrow("MCP broker request failed");
    expect(runRequests).toHaveLength(previousRuns + 2);
    expect([listRequests, toolListRequests]).toEqual([6, 6]);
  } finally {
    broker.close();
  }
});

test("reuses a catalog across closed brokers within the same agent and originator scope", async () => {
  const agentId = `agent-${crypto.randomUUID()}`;
  let serverLists = 0;
  let toolLists = 0;

  async function callInNewBroker(agentId: string, originatorToken: string) {
    const broker = createMcpSubprocessBroker({
      agentId,
      getScope: () => ({ agentId, originatorToken }),
      getClient: async () => ({
        get: async (path) => {
          if (path.endsWith("/tools")) {
            toolLists++;
            return [{ id: "query-id", name: "query" }];
          }
          serverLists++;
          return [{ id: "db-id", server_name: "db" }];
        },
        post: async (path) => ({ status: "success", func_return: path }),
      }),
    });
    try {
      const call = createMcpSubprocessToolCaller(broker.env);
      if (!call) throw new Error("Missing broker credentials");
      expect(
        await call({
          agentId,
          toolName: "mcp__db__query",
          args: {},
          hosted: true,
          inherit: false,
        }),
      ).toEqual({
        status: "success",
        funcReturn: `/v1/agents/${agentId}/mcp-servers/db-id/tools/query-id/run`,
      });
      return [serverLists, toolLists];
    } finally {
      broker.close();
    }
  }

  expect(await callInNewBroker(agentId, "originator-1")).toEqual([1, 1]);
  expect(await callInNewBroker(agentId, "originator-1")).toEqual([1, 1]);
  expect(await callInNewBroker(agentId, "originator-2")).toEqual([2, 2]);
  expect(await callInNewBroker(`${agentId}-other`, "originator-1")).toEqual([
    3, 3,
  ]);
});
