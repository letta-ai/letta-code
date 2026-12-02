import { expect, mock, spyOn, test } from "bun:test";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type { createAgent } from "@/agent/create";
import type { Backend } from "@/backend";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import type { launchListenerConversation } from "@/headless-listener-launch";
import { type Settings, settingsManager } from "@/settings-manager";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { launchSameComputerListenerSubagent } from "./listener-subagent-launch";
import {
  composeSubagentChildEnv,
  shouldLaunchThroughListener,
} from "./subagent-launcher";

setupRuntimeModelCatalogFixture();

const agentId = "agent-child";
const conversationId = "conv-child";
const receipt: EnqueueReceipt = {
  connection_id: "conn-device",
  agent_id: agentId,
  conversation_id: conversationId,
  client_message_id: "message-child",
  workflow_id: "workflow-child",
  super_run_id: "super-run-child",
  status: "queued",
};

function fixture() {
  const backend = {
    capabilities: {
      environmentRouting: true,
      localModelCatalog: false,
    } as Backend["capabilities"],
    retrieveAgent: mock<Backend["retrieveAgent"]>(
      async () =>
        ({
          id: agentId,
          tools: [],
        }) as unknown as AgentState,
    ),
    retrieveConversation: mock<Backend["retrieveConversation"]>(
      async () =>
        ({
          agent_id: agentId,
        }) as Awaited<ReturnType<Backend["retrieveConversation"]>>,
    ),
    createConversation: mock<Backend["createConversation"]>(
      async () =>
        ({
          id: conversationId,
        }) as Awaited<ReturnType<Backend["createConversation"]>>,
    ),
    retrieveRun: mock<Backend["retrieveRun"]>(),
    updateAgent: mock<Backend["updateAgent"]>(),
    updateConversation: mock<Backend["updateConversation"]>(),
  };
  const launch = mock<typeof launchListenerConversation>(async () => ({
    status: "queued",
    receipt,
  }));
  const options: Parameters<typeof launchSameComputerListenerSubagent>[0] = {
    backend,
    connectionId: "conn-device",
    ephemeral: false,
    fork: false,
    existingConversationId: conversationId,
    type: "explore",
    model: null,
    cwd: "/workspace/project",
    env: {
      LETTA_CODE_AGENT_ROLE: "subagent",
      LETTA_PARENT_AGENT_ID: "agent-parent",
      LETTA_PARENT_CONVERSATION_ID: "conv-parent",
      LETTA_ACTING_USER_ID: "user-actor",
      TRANSCRIPT_PATH: "/tmp/child.jsonl",
    },
    prompt: "Inspect the fixtures.",
    allowedTools: ["Read"],
    extraTools: ["TaskStop"],
    skills: ["fixture-review"],
    maxTurns: 4,
    clientMessageId: "message-child",
  };
  return { backend, launch, options };
}

test("sends a forked preset's allowlist only as execution settings", async () => {
  const { options, launch } = fixture();
  await launchSameComputerListenerSubagent({ ...options, fork: true }, launch);
  const settings = launch.mock.calls[0]?.[0].settings;
  expect(settings?.runtime_allowed_tools).toEqual(["Read"]);
  expect(settings).not.toHaveProperty("tools");
});

test("creates a fresh agent-backed child with skills disabled for reflection", async () => {
  const { backend, options, launch } = fixture();
  const create = mock<typeof createAgent>(async () => ({
    agent: await backend.retrieveAgent(agentId),
    provenance: { isNew: true, blocks: [] },
  }));
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        existingConversationId: undefined,
        type: "reflection",
        parentAgentId: "agent-parent",
        parentConversationId: "conv-parent",
        env: { ...options.env, LETTA_SUBAGENT_NAME: "Child" },
      },
      launch,
      create,
    ),
  ).toEqual(receipt);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      isSubagent: true,
      systemPromptPreset: "reflection",
      tags: ["type:reflection", "parent:agent-parent"],
      baseTools: [],
    }),
  );
  expect(backend.createConversation).toHaveBeenCalledWith({
    agent_id: agentId,
    parent_conversation_id: "conv-parent",
    is_subagent: true,
  });
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({ skillSources: [] }),
  );
});

test("launches a fresh ephemeral child directly with its detached scope", async () => {
  const { backend, options, launch } = fixture();
  options.env = composeSubagentChildEnv({
    parentProcessEnv: {
      ...options.env,
      LETTA_SUBAGENT_REASONING_EFFORT: "xhigh",
    },
    parentAgentId: "agent-parent",
    parentModelLimits: {
      model: "anthropic/claude-sonnet-4-6",
      contextWindowLimit: 61_000,
      maxOutputTokens: 6_001,
    },
    launchProfile: undefined,
    inheritedPrimaryRoot: null,
  });
  options.model = "sonnet-4.6";
  options.systemPromptOverride = "Inspect the fixtures.";
  backend.retrieveConversation.mockResolvedValue({
    id: conversationId,
    agent_id: null,
    model: "anthropic/claude-sonnet-4-6",
  } as unknown as Awaited<ReturnType<Backend["retrieveConversation"]>>);
  backend.updateConversation.mockRejectedValue(
    new Error("403: model configuration updates are forbidden"),
  );
  const detachedReceipt = {
    ...receipt,
    agent_id: null,
    parent_agent_id: "agent-parent",
  };
  launch.mockResolvedValue({ status: "queued", receipt: detachedReceipt });
  const create = mock<typeof createAgent>();
  const settingsMock = spyOn(
    settingsManager,
    "getSettingsWithSecureTokens",
  ).mockResolvedValue({ env: {} } as Settings);
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ id: conversationId, agent_id: null }),
  );
  try {
    expect(
      await launchSameComputerListenerSubagent(
        {
          ...options,
          ephemeral: true,
          existingConversationId: undefined,
        },
        launch,
        create,
      ),
    ).toEqual(detachedReceipt);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).pathname).toBe("/v1/conversations/ephemeral");
    expect(request?.method).toBe("POST");
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: "anthropic/claude-sonnet-4-6",
      context_window_limit: 61_000,
      model_settings: {
        provider_type: "anthropic",
        effort: "max",
        max_output_tokens: 6_001,
      },
    });
  } finally {
    fetchMock.mockRestore();
    settingsMock.mockRestore();
  }
  expect(backend.retrieveAgent).not.toHaveBeenCalled();
  expect(backend.updateAgent).not.toHaveBeenCalled();
  expect(backend.updateConversation).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(backend.createConversation).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: "conn-device",
      scope: {
        agent_id: null,
        conversation_id: conversationId,
        acting_user_id: "user-actor",
      },
      parentAgentId: "agent-parent",
      noWait: true,
    }),
  );
});

test("lets the server inherit the parent model for an ephemeral child", async () => {
  const { options, launch } = fixture();
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ id: conversationId, agent_id: null }),
  );
  const settingsMock = spyOn(
    settingsManager,
    "getSettingsWithSecureTokens",
  ).mockResolvedValue({ env: {} } as Settings);
  try {
    await launchSameComputerListenerSubagent(
      {
        ...options,
        ephemeral: true,
        existingConversationId: undefined,
        model: "inherit",
        systemPromptOverride: "Inspect the fixtures.",
      },
      launch,
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).not.toHaveProperty("model");
    expect(body).toMatchObject({
      parent_agent_id: "agent-parent",
      is_subagent: true,
    });
  } finally {
    fetchMock.mockRestore();
    settingsMock.mockRestore();
  }
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: expect.objectContaining({
        agent_id: null,
        conversation_id: conversationId,
      }),
    }),
  );
});

test("rejects an explicit computer for an ephemeral launch", () => {
  expect(() =>
    shouldLaunchThroughListener({
      cloudBackend: true,
      ephemeral: true,
      computer: "other-device",
    }),
  ).toThrow("Ephemeral conversations cannot be routed to a Cloud computer");
});

test("keeps unsandboxed subagents on the shared listener", async () => {
  const { options, launch } = fixture();
  expect(
    await launchSameComputerListenerSubagent(
      { ...options, sandbox: "none" },
      launch,
    ),
  ).toEqual(receipt);
});

test.each(["memory-write", "read-only", "cross-agent"] as const)(
  "leaves %s sandbox subagents on the whole-process local subprocess path",
  async (sandbox) => {
    const { backend, options, launch } = fixture();
    expect(
      await launchSameComputerListenerSubagent({ ...options, sandbox }, launch),
    ).toBeNull();
    expect(backend.retrieveConversation).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  },
);

test("reuses a prepared detached worker directly on the shared listener", async () => {
  const { backend, options, launch } = fixture();
  options.env.LETTA_SUBAGENT_REASONING_EFFORT = "xhigh";
  backend.retrieveConversation.mockResolvedValue({
    agent_id: null,
    id: conversationId,
    model: "openai/gpt-5.4",
    parent_agent_id: "agent-parent",
  } as unknown as Awaited<ReturnType<Backend["retrieveConversation"]>>);
  backend.updateConversation.mockRejectedValue(
    new Error("403: model configuration updates are forbidden"),
  );
  const detachedReceipt = {
    ...receipt,
    agent_id: null,
    parent_agent_id: "agent-parent",
  };
  launch.mockResolvedValue({ status: "queued", receipt: detachedReceipt });
  expect(
    await launchSameComputerListenerSubagent(
      { ...options, preparedDetached: true },
      launch,
    ),
  ).toEqual(detachedReceipt);
  expect(backend.retrieveAgent).not.toHaveBeenCalled();
  expect(backend.updateConversation).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: options.connectionId,
      parentAgentId: "agent-parent",
      scope: {
        agent_id: null,
        conversation_id: conversationId,
        acting_user_id: "user-actor",
      },
    }),
  );
});
