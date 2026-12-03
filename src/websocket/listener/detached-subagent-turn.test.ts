import { expect, spyOn, test } from "bun:test";
import { getBackend } from "@/backend";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { runWithRuntimeContext } from "@/runtime-context";
import { getShellEnv } from "@/tools/impl/shell-env";
import {
  getExecutionContextById,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  __testOverrideSecretsBackend,
  clearSecretsCache,
  loadSecrets,
} from "@/utils/secrets-store";
import { refreshAndListVariables } from "@/utils/variables-store";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { getConversationPermissionModeState } from "./permission-mode";
import { prepareListenerTurn } from "./turn-setup";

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
  __testOverrideSecretsBackend({
    capabilities: { serverSecrets: true },
    listAgentSecrets: async (id) => {
      expect(id).toBe(agentId);
      return [{ key: "TEST_SECRET", value: "fixture" }];
    },
    updateAgent: async () => ({}),
  });
  const listener = createRuntime();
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
          messages: [{ role: "user", content: "Run the fixture" }],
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
