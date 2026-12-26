import { afterEach, expect, spyOn, test } from "bun:test";
import { setConversationId } from "@/agent/context";
import { getBackend } from "@/backend";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { runWithRuntimeContext } from "@/runtime-context";
import { getShellEnv } from "@/tools/impl/shell-env";
import {
  clearExternalTools,
  executeTool,
  getExecutionContextById,
  releaseToolExecutionContext,
} from "@/tools/manager";
import type { ExternalToolCallRequestMessage } from "@/types/protocol_v2";
import {
  __testOverrideSecretsBackend,
  clearSecretsCache,
  loadSecrets,
} from "@/utils/secrets-store";
import { refreshAndListVariables } from "@/utils/variables-store";
import { openListenerConnection } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  handleExternalToolCallResponseCommand,
  installExternalToolBridge,
  registerRuntimeExternalTools,
} from "./external-tools";
import { createRuntime, stopRuntime } from "./lifecycle";
import { getConversationPermissionModeState } from "./permission-mode";
import {
  __testSetFreshnessMs,
  ensureSecretsHydratedForAgent,
} from "./secrets-sync";
import { prepareListenerTurn } from "./turn-setup";

afterEach(() => setConversationId(null));

test("a detached listener child uses its persisted parent for vaults, MCP, and shell identity", async () => {
  const agentId = "agent-detached-parent";
  const conversationId = "conv-detached-child";
  const backend = getBackend();
  const conversation = spyOn(backend, "retrieveConversation").mockResolvedValue(
    {
      id: conversationId,
      agent_id: null,
      parent_agent_id: agentId,
      is_subagent: true,
      model: "openai/gpt-4.1",
    } as unknown as Awaited<ReturnType<typeof backend.retrieveConversation>>,
  );
  const parent = spyOn(backend, "retrieveAgent").mockImplementation(
    async (id) => {
      expect(id).toBe(agentId);
      return {
        id,
        tags: [],
        variables: [{ key: "TEST_VARIABLE", value: "fixture" }],
      } as unknown as Awaited<ReturnType<typeof backend.retrieveAgent>>;
    },
  );
  let secret = "before";
  __testOverrideSecretsBackend({
    capabilities: { serverSecrets: true },
    listAgentSecrets: async (id) => {
      expect(id).toBe(agentId);
      return [{ key: "TEST_SECRET", value: secret }];
    },
    updateAgent: async () => ({}),
  });
  const listener = createRuntime();
  await ensureSecretsHydratedForAgent(listener, agentId);
  secret = "fixture";
  const runtime = getOrCreateScopedRuntime(listener, null, conversationId);
  runtime.executionSettings = {
    agent_role: "subagent",
    parent_agent_id: "agent-untrusted",
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
  };
  const workingDirectory = process.cwd();
  const turnLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory,
  });
  let contextId: string | undefined;
  try {
    const setup = await runWithRuntimeContext({}, () =>
      prepareListenerTurn({
        msg: {
          type: "message",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<system-reminder>Secret TEST_SECRET was updated.</system-reminder>",
                },
              ],
            },
          ],
        },
        runtime,
        agentId: null,
        conversationId,
        workingDirectory,
        permissionModeState: getConversationPermissionModeState(
          listener,
          null,
          conversationId,
        ),
        turnLease,
      }),
    );
    expect(setup.kind).toBe("ready");
    if (setup.kind !== "ready") throw new Error("Expected a prepared turn");
    contextId = setup.preparedToolContext.preparedToolContext.contextId;
    const context = getExecutionContextById(contextId);
    expect(context?.runtimeContext.agentId).toBe(conversationId);
    expect(runtime.agentId).toBeNull();
    if (!context) throw new Error("Missing tool execution context");
    await runWithRuntimeContext(context.runtimeContext, async () => {
      expect(loadSecrets()).toEqual({ TEST_SECRET: "fixture" });
      expect(await refreshAndListVariables()).toEqual([
        { key: "TEST_VARIABLE", value: "fixture" },
      ]);
      expect(await getMcpScopeAgentId(conversationId)).toBe(agentId);
      expect(await getShellEnv()).toMatchObject({
        AGENT_ID: agentId,
        LETTA_AGENT_ID: agentId,
      });
    });
  } finally {
    if (contextId) releaseToolExecutionContext(contextId);
    __testOverrideSecretsBackend(null);
    clearSecretsCache(agentId);
    conversation.mockRestore();
    parent.mockRestore();
  }
});

const PARENT_AGENT_ID = "agent-detached-parent";

test.each([
  ["detached subagent tools under the parent", null, true, PARENT_AGENT_ID],
  ["detached subagent tools under its own scope", null, true, null],
  ["detached non-subagent", null, false, null],
  ["agent turn", "agent-owner", false, "agent-owner"],
] as const)(
  "%s resolve and execute in the registered runtime scope",
  async (_label, agentId, subagent, registeredAgentId) => {
    const conversationId = "conv-external-tools";
    const connectionId = "tool-host";
    const backend = getBackend();
    const conversation = spyOn(
      backend,
      "retrieveConversation",
    ).mockResolvedValue({
      id: conversationId,
      agent_id: agentId,
      parent_agent_id: PARENT_AGENT_ID,
      is_subagent: agentId === null,
      model: "openai/gpt-4.1",
    } as unknown as Awaited<ReturnType<typeof backend.retrieveConversation>>);
    const agent = spyOn(backend, "retrieveAgent").mockImplementation(
      async (id) =>
        ({ id, tags: [], variables: [] }) as unknown as Awaited<
          ReturnType<typeof backend.retrieveAgent>
        >,
    );
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async () => [],
      updateAgent: async () => ({}),
    });
    const listener = createRuntime();
    const requests: ExternalToolCallRequestMessage[] = [];
    openListenerConnection({
      runtime: listener,
      connectionId,
      writer: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send(data: string) {
          const request = JSON.parse(data);
          if (request.type !== "external_tool_call_request") return;
          requests.push(request);
          queueMicrotask(() =>
            handleExternalToolCallResponseCommand(listener, connectionId, {
              type: "external_tool_call_response",
              request_id: request.request_id,
              result: { content: [{ type: "text", text: "posted" }] },
            }),
          );
        },
      },
      options: {
        connectionId,
        wsUrl: "wss://example.test/listener",
        deviceId: "test-device",
        connectionName: connectionId,
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      },
    });
    installExternalToolBridge(listener);
    registerRuntimeExternalTools(
      listener,
      connectionId,
      { agent_id: registeredAgentId, conversation_id: conversationId },
      [
        {
          tools: [
            {
              name: "reply",
              description: "Reply to the host",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      ],
    );
    const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
    if (subagent) {
      runtime.executionSettings = {
        agent_role: "subagent",
        allowed_tools: [],
        disallowed_tools: [],
        disable_memory_guard: false,
      };
    }
    const workingDirectory = process.cwd();
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory,
    });
    let contextId: string | undefined;
    try {
      const setup = await runWithRuntimeContext({}, () =>
        prepareListenerTurn({
          msg: {
            type: "message",
            messages: [{ role: "user", content: "Reply to the host" }],
          },
          runtime,
          agentId,
          conversationId,
          connectionId,
          workingDirectory,
          permissionModeState: getConversationPermissionModeState(
            listener,
            agentId,
            conversationId,
          ),
          turnLease,
        }),
      );
      if (setup.kind !== "ready") throw new Error("Expected a prepared turn");
      contextId = setup.preparedToolContext.preparedToolContext.contextId;
      expect(
        setup.preparedToolContext.preparedToolContext.clientTools.map(
          (tool) => tool.name,
        ),
      ).toContain("reply");
      const result = await executeTool(
        "reply",
        {},
        { toolContextId: contextId, toolCallId: "call-reply" },
      );
      expect(result.toolReturn).toBe("posted");
      expect(requests.map((request) => request.runtime)).toEqual([
        { agent_id: registeredAgentId, conversation_id: conversationId },
      ]);
    } finally {
      if (contextId) releaseToolExecutionContext(contextId);
      stopRuntime(listener, true);
      clearExternalTools();
      __testOverrideSecretsBackend(null);
      conversation.mockRestore();
      agent.mockRestore();
    }
  },
);

test("detached listener turn does not block on a stale parent secrets refresh", async () => {
  const agentId = "agent-detached-stale-parent";
  const conversationId = "conv-detached-stale-child";
  const backend = getBackend();
  const conversation = spyOn(backend, "retrieveConversation").mockResolvedValue(
    {
      id: conversationId,
      agent_id: null,
      parent_agent_id: agentId,
      is_subagent: true,
      model: "openai/gpt-4.1",
    } as unknown as Awaited<ReturnType<typeof backend.retrieveConversation>>,
  );
  const parent = spyOn(backend, "retrieveAgent").mockResolvedValue({
    id: agentId,
    tags: [],
    variables: [],
  } as unknown as Awaited<ReturnType<typeof backend.retrieveAgent>>);

  const stalled =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  let secretFetches = 0;
  __testOverrideSecretsBackend({
    capabilities: { serverSecrets: true },
    listAgentSecrets: async () => {
      secretFetches += 1;
      if (secretFetches === 1) {
        return [{ key: "PARENT_SECRET", value: "cached" }];
      }
      return stalled.promise;
    },
    updateAgent: async () => ({}),
  });

  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, null, conversationId);
  runtime.executionSettings = {
    agent_role: "subagent",
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
  };
  await ensureSecretsHydratedForAgent(listener, agentId);
  __testSetFreshnessMs(0);

  const workingDirectory = process.cwd();
  const turnLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory,
  });
  let contextId: string | undefined;
  try {
    const setup = await runWithRuntimeContext({}, () =>
      prepareListenerTurn({
        msg: {
          type: "message",
          messages: [{ role: "user", content: "Continue work" }],
        },
        runtime,
        agentId: null,
        conversationId,
        workingDirectory,
        permissionModeState: getConversationPermissionModeState(
          listener,
          null,
          conversationId,
        ),
        turnLease,
      }),
    );
    expect(setup.kind).toBe("ready");
    if (setup.kind !== "ready") throw new Error("Expected a prepared turn");
    contextId = setup.preparedToolContext.preparedToolContext.contextId;
    expect(loadSecrets(conversationId)).toEqual({ PARENT_SECRET: "cached" });
    expect(secretFetches).toBe(2);
    expect(listener.secretsHydrationByAgent.has(agentId)).toBe(true);

    stalled.resolve([{ key: "PARENT_SECRET", value: "refreshed" }]);
    await listener.secretsHydrationByAgent.get(agentId);
    expect(loadSecrets(conversationId)).toEqual({ PARENT_SECRET: "refreshed" });
  } finally {
    stalled.resolve([]);
    if (contextId) releaseToolExecutionContext(contextId);
    __testSetFreshnessMs(null);
    __testOverrideSecretsBackend(null);
    clearSecretsCache(agentId);
    conversation.mockRestore();
    parent.mockRestore();
  }
});
