import { expect, mock, test } from "bun:test";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type { createAgent } from "@/agent/create";
import type { Backend } from "@/backend";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import type { createHeadlessEphemeralConversation } from "@/headless-ephemeral-startup";
import type { launchListenerConversation } from "@/headless-listener-launch";
import { launchSameComputerListenerSubagent } from "./listener-subagent-launch";
import { shouldLaunchThroughListener } from "./subagent-launcher";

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

test("launches an existing conversation with scoped settings and returns the receipt", async () => {
  const { backend, options, launch } = fixture();
  expect(await launchSameComputerListenerSubagent(options, launch)).toEqual(
    receipt,
  );
  expect(backend.retrieveConversation).toHaveBeenCalledWith(conversationId);
  expect(backend.createConversation).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: "conn-device",
      scope: {
        agent_id: agentId,
        conversation_id: conversationId,
        acting_user_id: "user-actor",
      },
      cwd: "/workspace/project",
      mode: "unrestricted",
      clientMessageId: "message-child",
      noWait: true,
      handleProcessSignals: false,
      settings: expect.objectContaining({
        tools: ["Read", "TaskStop"],
        allowed_tools: expect.arrayContaining(["Read(**)"]),
        max_turns: 4,
        preload_skills: ["fixture-review"],
        parent_agent_id: "agent-parent",
        parent_conversation_id: "conv-parent",
        agent_role: "subagent",
        transcript_path: "/tmp/child.jsonl",
      }),
    }),
  );
});

test("sends a forked preset's allowlist only as execution settings", async () => {
  const { options, launch } = fixture();
  await launchSameComputerListenerSubagent({ ...options, fork: true }, launch);
  const settings = launch.mock.calls[0]?.[0].settings;
  expect(settings?.runtime_allowed_tools).toEqual(["Read"]);
  expect(settings).not.toHaveProperty("tools");
});

test("creates a conversation when launching an existing agent without a conversation", async () => {
  const { backend, options, launch } = fixture();
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        existingAgentId: agentId,
        existingConversationId: undefined,
      },
      launch,
    ),
  ).toEqual(receipt);
  expect(backend.createConversation).toHaveBeenCalledWith({
    agent_id: agentId,
  });
});

test.each([
  { connectionId: undefined },
  { connectionId: "listener" },
  { launchProfile: "memory-subagent" },
  { environment: "other-device" },
])("leaves %o on the subprocess path", async (overrides) => {
  const { backend, options, launch } = fixture();
  expect(
    await launchSameComputerListenerSubagent(
      { ...options, ephemeral: true, ...overrides },
      launch,
    ),
  ).toBeNull();
  expect(backend.retrieveConversation).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

test("leaves local backend launches on the subprocess path", async () => {
  const { backend, options, launch } = fixture();
  backend.capabilities.environmentRouting = false;
  expect(
    await launchSameComputerListenerSubagent(
      { ...options, ephemeral: true },
      launch,
    ),
  ).toBeNull();
  expect(launch).not.toHaveBeenCalled();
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

test("leaves existing detached conversations on the existing path", async () => {
  const { backend, options, launch } = fixture();
  backend.retrieveConversation.mockResolvedValue({
    agent_id: null,
    id: conversationId,
    model: "provider/model",
  } as unknown as Awaited<ReturnType<Backend["retrieveConversation"]>>);
  expect(await launchSameComputerListenerSubagent(options, launch)).toBeNull();
  expect(backend.retrieveAgent).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

test("launches a fresh ephemeral child directly with its detached scope", async () => {
  const { backend, options, launch } = fixture();
  options.env.LETTA_SUBAGENT_REASONING_EFFORT = "xhigh";
  backend.retrieveConversation.mockResolvedValue({
    id: conversationId,
    agent_id: null,
    model: "openai/gpt-5.4",
  } as unknown as Awaited<ReturnType<Backend["retrieveConversation"]>>);
  backend.updateConversation.mockImplementation(async () => {
    expect(launch).not.toHaveBeenCalled();
    return backend.retrieveConversation(conversationId);
  });
  const detachedReceipt = {
    ...receipt,
    agent_id: null,
    parent_agent_id: "agent-parent",
  };
  launch.mockResolvedValue({ status: "queued", receipt: detachedReceipt });
  const create = mock<typeof createAgent>();
  const createEphemeral = mock<typeof createHeadlessEphemeralConversation>(
    async () => ({
      agent: { id: conversationId } as AgentState,
      conversationId,
      parentAgentId: "agent-parent",
    }),
  );
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        ephemeral: true,
        existingConversationId: undefined,
      },
      launch,
      create,
      createEphemeral,
    ),
  ).toEqual(detachedReceipt);
  expect(backend.retrieveAgent).not.toHaveBeenCalled();
  expect(backend.updateAgent).not.toHaveBeenCalled();
  expect(backend.updateConversation).toHaveBeenCalledWith(conversationId, {
    model_settings: expect.objectContaining({
      reasoning: expect.objectContaining({ reasoning_effort: "xhigh" }),
    }),
  });
  expect(create).not.toHaveBeenCalled();
  expect(backend.createConversation).not.toHaveBeenCalled();
  expect(createEphemeral).toHaveBeenCalledWith(
    expect.objectContaining({
      backendMode: "api",
      env: options.env,
      systemPromptPreset: "explore",
    }),
  );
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

test("rejects an explicit computer for an ephemeral launch", () => {
  expect(() =>
    shouldLaunchThroughListener({
      cloudBackend: true,
      ephemeral: true,
      computer: "other-device",
    }),
  ).toThrow("Ephemeral conversations cannot be routed to a Cloud computer");
});

test("applies reasoning to the child conversation before listener enqueue", async () => {
  const { backend, options, launch } = fixture();
  backend.retrieveConversation.mockResolvedValue({
    id: conversationId,
    agent_id: agentId,
    model: "openai/gpt-5.4",
    model_settings: { provider_type: "openai", reasoning: { summary: "auto" } },
  } as Awaited<ReturnType<Backend["retrieveConversation"]>>);
  options.env.LETTA_SUBAGENT_REASONING_EFFORT = "xhigh";
  backend.updateConversation.mockImplementation(async () => {
    expect(launch).not.toHaveBeenCalled();
    return backend.retrieveConversation(conversationId);
  });
  expect(await launchSameComputerListenerSubagent(options, launch)).toEqual(
    receipt,
  );
  expect(backend.updateConversation).toHaveBeenCalledWith(conversationId, {
    model_settings: {
      provider_type: "openai",
      reasoning: { summary: "auto", reasoning_effort: "xhigh" },
    },
  });
  expect(backend.updateAgent).not.toHaveBeenCalled();
});

test("keeps recall on the shared listener and passes sandbox_profile read-only unless LETTA_FS_SANDBOX=0", async () => {
  const { options, launch } = fixture();
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        type: "recall",
        fork: true,
        sandbox: "read-only",
        allowedTools: ["Bash", "Read"],
        env: { ...options.env, LETTA_FS_SANDBOX: "1" },
      },
      launch,
    ),
  ).toEqual(receipt);
  expect(launch.mock.calls[0]?.[0].settings?.sandbox_profile).toBe("read-only");

  launch.mockClear();
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        type: "recall",
        fork: true,
        sandbox: "read-only",
        allowedTools: ["Bash", "Read"],
        env: { ...options.env, LETTA_FS_SANDBOX: "0" },
      },
      launch,
    ),
  ).toEqual(receipt);
  expect(launch.mock.calls[0]?.[0].settings?.sandbox_profile).toBeUndefined();

  launch.mockClear();
  expect(
    await launchSameComputerListenerSubagent(
      {
        ...options,
        sandbox: "none",
      },
      launch,
    ),
  ).toEqual(receipt);
  expect(launch.mock.calls[0]?.[0].settings?.sandbox_profile).toBeUndefined();
});

test.each(["memory-write", "cross-agent"] as const)(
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
