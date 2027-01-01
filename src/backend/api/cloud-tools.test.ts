import { expect, test } from "bun:test";
import Letta from "@letta-ai/letta-client";
import {
  deleteMcpOriginatorToken,
  setMcpOriginatorToken,
} from "@/agent/mcp-originator-tokens";
import { runWithRuntimeContext } from "@/runtime-context";
import { __testOverrideGetClient } from "./client";
import {
  callCloudTool,
  getCloudToolsClient,
  listCloudTools,
} from "./cloud-tools";
import { createMcpSubprocessBroker } from "./mcp-subprocess-broker";
import { createMcpSubprocessBrokerClient } from "./mcp-subprocess-client";

test("scopes direct cloud tool discovery by endpoint, credential, and originator token", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  let apiKey = `key-${crypto.randomUUID()}`;
  let baseURL = "https://api.example.com";
  const catalog = { serverName: "example", instructions: "", tools: [] };
  const requests: Array<string | null> = [];
  __testOverrideGetClient(
    async () =>
      new Letta({
        apiKey,
        baseURL,
        maxRetries: 0,
        fetch: async (_url, options) => {
          const headers = new Headers(options?.headers);
          const token = headers.get("x-letta-mcp-originator-token");
          requests.push(token);
          return token?.startsWith("allowed-")
            ? Response.json(catalog)
            : Response.json({}, { status: 403 });
        },
      }),
  );
  const discover = async () => listCloudTools(await getCloudToolsClient({}));
  const discoverAsOriginator = () =>
    runWithRuntimeContext({ mcpOriginatorSuperRunId: runId }, discover);
  try {
    await expect(discover()).rejects.toMatchObject({ status: 403 });
    await expect(discover()).rejects.toMatchObject({ status: 403 });
    expect(requests).toEqual([null]);

    setMcpOriginatorToken(runId, "allowed-first");
    expect(
      await Promise.all([discoverAsOriginator(), discoverAsOriginator()]),
    ).toEqual([catalog, catalog]);
    expect(await discoverAsOriginator()).toEqual(catalog);

    setMcpOriginatorToken(runId, "denied");
    await expect(discoverAsOriginator()).rejects.toMatchObject({ status: 403 });
    await expect(discoverAsOriginator()).rejects.toMatchObject({ status: 403 });

    setMcpOriginatorToken(runId, "allowed-second");
    expect(await discoverAsOriginator()).toEqual(catalog);
    expect(requests).toEqual([
      null,
      "allowed-first",
      "denied",
      "allowed-second",
    ]);

    apiKey = `key-${crypto.randomUUID()}`;
    expect(await discoverAsOriginator()).toEqual(catalog);
    baseURL = "https://other.example.com";
    expect(await discoverAsOriginator()).toEqual(catalog);
    expect(requests).toHaveLength(6);
  } finally {
    deleteMcpOriginatorToken(runId);
    __testOverrideGetClient(null);
  }
});

test("direct cloud tool discovery retries after rate limits and server errors", async () => {
  const catalog = { serverName: "example", instructions: "", tools: [] };
  const statuses = [429, 500];
  const timeouts: Array<string | null> = [];
  const upstream = new Letta({
    baseURL: "https://api.example.com",
    apiKey: `key-${crypto.randomUUID()}`,
    fetch: async (_url, options) => {
      const headers = new Headers(options?.headers);
      timeouts.push(headers.get("x-stainless-timeout"));
      const status = statuses.shift();
      return status
        ? Response.json({}, { status, headers: { "Retry-After": "0" } })
        : Response.json(catalog);
    },
  });
  __testOverrideGetClient(async () => upstream);
  try {
    const client = await getCloudToolsClient({});
    await expect(listCloudTools(client)).rejects.toMatchObject({ status: 429 });
    await expect(listCloudTools(client)).rejects.toMatchObject({ status: 500 });
    expect(await listCloudTools(client)).toEqual(catalog);
    expect(timeouts).toEqual(["3", "3", "3"]);
  } finally {
    __testOverrideGetClient(null);
  }
});

test("broker forwards only exact cloud tool routes with fresh parent proof", async () => {
  let token = "first-proof";
  const requests: Array<{ path: string; options: unknown }> = [];
  const broker = createMcpSubprocessBroker({
    agentId: "parent",
    getScope: () => ({ agentId: "parent", originatorToken: token }),
    getClient: async () => ({
      get: async () => null,
      post: async (path, options) => {
        requests.push({ path, options });
        return path.endsWith("/list")
          ? { serverName: "example", instructions: "context", tools: [] }
          : { content: [{ type: "text", text: "result" }] };
      },
    }),
  });
  try {
    expect(JSON.stringify(broker.env)).not.toContain(token);
    const client = createMcpSubprocessBrokerClient(broker.env);
    if (!client) throw new Error("missing broker");
    await listCloudTools(client);
    token = "second-proof";
    await callCloudTool(client, "future_tool", {});
    expect(requests).toEqual([
      {
        path: "/v1/subagent-tools/list",
        options: {
          timeout: 3_000,
          maxRetries: 0,
          body: {},
          headers: {
            "x-letta-mcp-originator-token": "first-proof",
            "x-letta-mcp-originator-isolation": "1",
          },
        },
      },
      {
        path: "/v1/subagent-tools/call",
        options: {
          body: { name: "future_tool", arguments: {} },
          headers: {
            "x-letta-mcp-originator-token": "second-proof",
            "x-letta-mcp-originator-isolation": "1",
          },
        },
      },
    ]);
    for (const path of [
      "/v1/subagent-tools/call?agent=other",
      "/v1/subagent-tools/../agents",
      "/v1/subagent-tools/delete",
    ])
      await expect(client.post(path)).rejects.toThrow();
    await expect(client.get("/v1/subagent-tools/list")).rejects.toThrow();
    expect(requests).toHaveLength(2);
  } finally {
    broker.close();
  }
});

test("local MCP commands never initialize cloud credentials for optional tools", async () => {
  const { resolveBackendMode, setConfiguredBackendMode } = await import(
    "@/backend/backend-mode"
  );
  const previous = resolveBackendMode();
  setConfiguredBackendMode("local");
  try {
    await expect(getCloudToolsClient({})).rejects.toThrow(
      "require the API backend",
    );
  } finally {
    setConfiguredBackendMode(previous);
  }
});

test("an injected local backend cannot discover API tools under an API mode flag", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { getBackend, __testSetBackend } = await import("@/backend");
  const { LocalBackend } = await import("@/backend/local");
  const { resolveBackendMode, setConfiguredBackendMode } = await import(
    "@/backend/backend-mode"
  );
  const previousBackend = getBackend();
  const previousMode = resolveBackendMode();
  const storageDir = await mkdtemp(join(tmpdir(), "local-cloud-tools-"));
  setConfiguredBackendMode("api");
  __testSetBackend(new LocalBackend({ storageDir, memfsEnabled: false }));
  try {
    await expect(getCloudToolsClient({})).rejects.toThrow(
      "does not support API tools",
    );
  } finally {
    __testSetBackend(previousBackend);
    setConfiguredBackendMode(previousMode);
    await rm(storageDir, { recursive: true, force: true });
  }
});
