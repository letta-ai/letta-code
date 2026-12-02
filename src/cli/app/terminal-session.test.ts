import { expect, mock, test } from "bun:test";
import type {
  CanUseToolCallback,
  LettaCodeSession,
  SDKMessage,
} from "@letta-ai/letta-agent-sdk";
import { TerminalSession } from "./terminal-session";

function connection() {
  let controller!: ReadableStreamDefaultController<SDKMessage>;
  const messages = new ReadableStream<SDKMessage>({
    start(stream) {
      controller = stream;
    },
  });
  const send = mock(async (_text: string, _options: { otid: string }) => {});
  const abort = mock(async () => {});
  const session = {
    onDeviceStatus: () => () => {},
    getDeviceStatus: async () => ({}),
    ready: async () => ({}),
    recoverPendingApprovals: async () => ({}),
    listMessages: async () => ({ messages: [] }),
    stream: () => messages.values(),
    send,
    abort,
    close: () => controller.close(),
  };
  return {
    session: session as unknown as LettaCodeSession,
    send,
    abort,
    push: (message: SDKMessage) => controller.enqueue(message),
  };
}

test("reconciles input by otid, ignores replay, and delegates queue, approval and interrupt", async () => {
  const transport = connection();
  let approve!: CanUseToolCallback;
  const store = new TerminalSession((callback) => {
    approve = callback;
    return transport.session;
  });
  const reading = store.connect();
  await Bun.sleep(0);
  await store.send("Hello");
  const otid = transport.send.mock.calls[0]?.[1].otid;
  expect(store.snapshot().rows[0]).toMatchObject({ otid });

  const delta: SDKMessage = {
    type: "assistant",
    uuid: "a",
    content: "Hi",
    runId: "r",
    seqId: 1,
  };
  transport.push(delta);
  transport.push(delta);
  transport.push({
    type: "queue_update",
    queue: [
      {
        id: "q",
        clientMessageId: "client",
        kind: "message",
        source: "user",
        content: "Next",
        enqueuedAt: "now",
      },
    ],
  });
  await Bun.sleep(0);
  expect(store.snapshot().rows.map((row) => row.kind)).toEqual([
    "user",
    "assistant",
  ]);
  expect(store.snapshot().rows[1]).toMatchObject({ text: "Hi" });
  transport.session.listMessages = async () => ({
    messages: [
      {
        id: "u",
        message_type: "user_message",
        content: "Hello",
        otid,
      } as never,
    ],
  });
  transport.push({
    type: "result",
    success: true,
    durationMs: 1,
    conversationId: "conv",
  });
  await Bun.sleep(0);
  expect(
    store.snapshot().rows.filter((row) => row.kind === "user"),
  ).toHaveLength(1);
  expect(store.snapshot().rows[0]?.uuid).toBe("u");
  expect(store.snapshot().queue[0]?.id).toBe("q");
  const decision = approve("Edit", { file: "demo" });
  expect(store.snapshot().approvals[0]?.name).toBe("Edit");
  const pending = store.snapshot().approvals[0];
  if (!pending) throw new Error("Missing approval");
  store.decide(pending, { behavior: "allow" });
  expect(await decision).toEqual({ behavior: "allow" });
  await store.interrupt();
  expect(transport.abort).toHaveBeenCalledTimes(1);
  store.close();
  await reading;
});

test("reconnect replaces the session, denies stale approvals and rebases history", async () => {
  const first = connection();
  const second = connection();
  second.session.listMessages = async () => ({
    agentId: "agent",
    conversationId: "conv",
    model: undefined,
    messages: [
      {
        id: "a",
        message_type: "assistant_message",
        content: "restored",
      } as never,
    ],
  });
  let approve!: CanUseToolCallback;
  const sessions = [first.session, second.session];
  const store = new TerminalSession((callback) => {
    approve = callback;
    return sessions.shift()!;
  });
  const reading = store.connect();
  await Bun.sleep(0);
  const stale = approve("Edit", {});
  const reopened = store.connect();
  await Bun.sleep(0);
  expect(await stale).toMatchObject({ behavior: "deny" });
  expect(store.snapshot().rows).toHaveLength(1);
  expect(store.snapshot().rows[0]).toMatchObject({ text: "restored" });
  store.close();
  await Promise.all([reading, reopened]);
});

test("default history includes its owning agent on the wire", async () => {
  const transport = connection();
  const requests: unknown[] = [];
  const session = Object.assign(transport.session, {
    conversationId: "default",
    agentId: "agent-example",
    sendCommand: async (command: unknown) => {
      requests.push(command);
      return {
        type: "conversation_messages_list_response",
        success: true,
        messages: [],
      };
    },
  });
  const store = new TerminalSession(() => session);
  const reading = store.connect();
  await Bun.sleep(0);
  expect(store.snapshot().status).toBe("online");
  expect(requests).toEqual([
    {
      type: "conversation_messages_list",
      conversation_id: "default",
      query: { agent_id: "agent-example", limit: 50, order: "desc" },
    },
  ]);
  store.close();
  await reading;
});

test("successive history windows keep older messages before the newest turn", async () => {
  const transport = connection();
  const messages = Array.from({ length: 53 }, (_, index) => ({
    id: `a-${index}`,
    message_type: "assistant_message",
    content: `row ${index}`,
  }));
  let end = 50;
  transport.session.listMessages = async () => ({
    messages: messages.slice(end - 50, end).reverse() as never,
  });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  end = 53;
  transport.push({
    type: "result",
    success: true,
    durationMs: 1,
    conversationId: "conv",
  });
  await Bun.sleep(0);
  expect(store.snapshot().rows.map((row) => row.uuid)).toEqual(
    messages.map((message) => message.id),
  );
  store.close();
  await reading;
});

test("a stale approval action cannot grant the next parallel request", async () => {
  const transport = connection();
  let approve!: CanUseToolCallback;
  const store = new TerminalSession((callback) => {
    approve = callback;
    return transport.session;
  });
  const reading = store.connect();
  await Bun.sleep(0);
  const first = approve("Edit", { file_path: "a" });
  const second = approve("Write", { file_path: "b" });
  const [a, b] = store.snapshot().approvals;
  if (!a || !b) throw new Error("Expected both requests");
  store.decide(a, { behavior: "deny", message: "Keep the original" });
  store.decide(a, { behavior: "allow", updatedPermissions: ["save-default"] });
  expect(store.snapshot().approvals).toEqual([b]);
  store.decide(b, { behavior: "allow", updatedPermissions: ["save-default"] });
  expect(await first).toEqual({
    behavior: "deny",
    message: "Keep the original",
  });
  expect(await second).toEqual({
    behavior: "allow",
    updatedPermissions: ["save-default"],
  });
  store.close();
  await reading;
});

test("a failed interrupt can be retried without dropping queued messages", async () => {
  const transport = connection();
  transport.abort.mockRejectedValueOnce(new Error("Cancel failed"));
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  transport.push({
    type: "queue_update",
    queue: [
      {
        id: "next",
        clientMessageId: "next",
        kind: "message",
        source: "user",
        content: "next",
        enqueuedAt: "now",
      },
    ],
  });
  await Bun.sleep(0);
  await store.interrupt();
  expect(store.snapshot().error).toBe("Cancel failed");
  await store.interrupt();
  expect(store.snapshot().activity).toBe("Interrupt requested");
  expect(store.snapshot().queue.map((item) => item.id)).toEqual(["next"]);
  store.close();
  await reading;
});

test("turn and subagent frames from another runtime or an older snapshot cannot replace device state", async () => {
  const transport = connection();
  Object.assign(transport.session, {
    agentId: "agent-a",
    conversationId: "conv-a",
  });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  const event = {
    runtime: { agent_id: "agent-a", conversation_id: "conv-a" },
    type: "update_subagent_state",
    event_seq: 12,
    subagents: [
      {
        subagent_id: "child",
        subagent_type: "Explorer",
        tool_calls: [{ id: "read", name: "Read", args: "{}" }],
        total_tokens: 42,
        description: "Checking files",
        status: "running",
      },
    ],
  };
  store.receiveRuntimeEvent(event);
  store.receiveRuntimeEvent({ ...event, event_seq: 11, subagents: [] });
  store.receiveRuntimeEvent({
    ...event,
    event_seq: 22,
    runtime: { agent_id: "agent-b", conversation_id: "conv-a" },
    subagents: [],
  });
  expect(store.snapshot().subagents).toMatchObject([
    {
      id: "child",
      type: "Explorer",
      description: "Checking files",
      status: "running",
      totalTokens: 42,
      toolCalls: [{ id: "read", name: "Read", args: "{}" }],
    },
  ]);
  store.receiveRuntimeEvent({
    ...event,
    type: "turn_finished",
    event_seq: 13,
    usage: { total_tokens: 77 },
  });
  store.receiveRuntimeEvent({
    ...event,
    type: "update_queue",
    event_seq: 5,
    queue: [
      { id: "waiting", paused: true },
      { id: "active", paused: false },
    ],
  });
  store.receiveRuntimeEvent({
    ...event,
    type: "update_queue",
    event_seq: 4,
    queue: [],
  });
  expect(store.snapshot().pausedQueueIds).toEqual(["waiting"]);
  expect(store.snapshot().tokens).toBe(77);
  const complete = {
    ...event,
    subagents: event.subagents.map((agent) => ({
      ...agent,
      status: "completed",
    })),
  };
  store.receiveRuntimeEvent({ ...complete, event_seq: 14 });
  store.receiveRuntimeEvent({ ...complete, event_seq: 15 });
  store.receiveRuntimeEvent({ ...event, event_seq: 16, subagents: [] });
  expect(store.snapshot().subagents).toEqual([]);
  expect(
    store.snapshot().notices.map((notice) => notice.group?.agents),
  ).toMatchObject([[{ id: "child", status: "completed", totalTokens: 42 }]]);
  store.close();
  await reading;
});

test("replayed nonblocking questions send only one answer while the turn continues", async () => {
  const transport = connection();
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  const questions = [
    {
      question: "Proceed?",
      header: "Plan",
      options: [
        { label: "Yes", description: "Run" },
        { label: "No", description: "Revise" },
      ],
    },
  ];
  transport.push({
    type: "tool_call",
    uuid: "call",
    toolName: "AskUserQuestion",
    toolCallId: "q",
    toolInput: { questions },
  });
  const result = {
    type: "tool_result" as const,
    uuid: "result",
    toolCallId: "q",
    isError: false,
    content: JSON.stringify({
      type: "ask_user_question",
      version: 2,
      toolCallId: "q",
      questions,
    }),
  };
  transport.push(result);
  await Bun.sleep(0);
  const question = store.snapshot().question;
  if (!question) throw new Error("Missing question");
  await Promise.all([
    store.answer(question, { "Proceed?": "Yes" }),
    store.answer(question),
  ]);
  transport.push(result);
  await Bun.sleep(0);
  expect(store.snapshot().question).toBeUndefined();
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(transport.send.mock.calls[0]?.[0]).toContain(
    "ask-user-question-response",
  );
  store.close();
  await reading;
});

test("recall removes the newest queued user draft once before restoring it", async () => {
  const transport = connection();
  const remove = mock(async (id: string) => ({
    removed: id === "newest",
    itemId: id,
  }));
  Object.assign(transport.session, { removeQueuedMessage: remove });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  transport.push({
    type: "queue_update",
    queue: ["first", "newest"].map((id) => ({
      id,
      clientMessageId: id,
      source: "user",
      kind: "message",
      content: id,
      enqueuedAt: "now",
    })),
  });
  await Bun.sleep(0);
  expect(
    await Promise.all([store.recallQueued(), store.recallQueued()]),
  ).toEqual(["newest", ""]);
  expect(await store.recallQueued()).toBe("");
  expect(store.snapshot().queue.map((item) => item.id)).toEqual(["first"]);
  store.close();
  await reading;
});

test("skills picker enables and disables the selected server path", async () => {
  const transport = connection();
  let enabled = false;
  const sendCommand = mock(async (command: Record<string, unknown>) => {
    if (command.type === "skill_enable") enabled = true;
    if (command.type === "skill_disable") enabled = false;
    return {
      success: true,
      output: JSON.stringify([
        {
          name: "build",
          label: "Build",
          path: "/skills/build",
          description: "Build",
          enabled,
        },
      ]),
    };
  });
  Object.assign(transport.session, { sendCommand });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  await store.send("/skills");
  await store.toggleSkill("/skills/build");
  expect(store.snapshot().skills?.[0]?.enabled).toBe(true);
  await store.toggleSkill("/skills/build");
  expect(store.snapshot().skills?.[0]?.enabled).toBe(false);
  expect(sendCommand.mock.calls.map(([cmd]) => cmd)).toContainEqual({
    type: "skill_enable",
    skill_path: "/skills/build",
  });
  expect(sendCommand.mock.calls.map(([cmd]) => cmd)).toContainEqual({
    type: "skill_disable",
    name: "build",
  });
  store.close();
  await reading;
});

test("creates the first local agent through the connected app server", async () => {
  const first = connection();
  const next = connection();
  const sendCommand = mock(async () => ({
    success: true,
    agent: { id: "local-agent-example" },
  }));
  const session = Object.assign(first.session, { sendCommand });
  const open = mock((_approve: CanUseToolCallback, target?: string) =>
    target ? next.session : session,
  );
  const store = new TerminalSession(open, {
    agents: {} as never,
    conversations: {} as never,
  });
  const reading = store.connect();
  await Bun.sleep(0);
  expect(session.agentId).toBeUndefined();
  await store.createPickerAgent("First", "local");
  expect(sendCommand).toHaveBeenCalledWith(
    {
      type: "agent_create",
      body: {
        name: "First",
        tags: ["origin:letta-code", "git-memory-enabled"],
      },
    },
    { responseType: "agent_create_response" },
  );
  expect(open.mock.calls.at(-1)?.[1]).toBe("local-agent-example");
  store.close();
  await reading;
});

test("finishes reasoning and commits a Write result before the turn ends", async () => {
  const transport = connection();
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  await store.send("Write the file");
  transport.push({ type: "reasoning", content: "Inspecting", uuid: "r" });
  await Bun.sleep(0);
  expect(store.snapshot().turnBytes).toBe(10);
  expect(store.snapshot().committed).toBe(1);
  transport.push({
    type: "tool_call",
    toolCallId: "write",
    toolName: "Write",
    toolInput: { file_path: "sample.txt" },
    uuid: "c",
  });
  await Bun.sleep(0);
  const reasoning = store.snapshot().rows[1];
  expect(store.snapshot().committed).toBe(2);
  expect(
    store.rowLifecycle.durations.get(reasoning!.key),
  ).toBeGreaterThanOrEqual(0);
  transport.push({
    type: "tool_result",
    toolCallId: "write",
    content: "Written",
    isError: false,
    uuid: "result",
  });
  transport.push({ type: "assistant", content: "Unfinished", uuid: "a" });
  await Bun.sleep(0);
  await store.send("Queue another");
  expect(store.snapshot().committed).toBe(3);
  expect(store.snapshot().turnActive).toBe(true);
  transport.push({
    type: "result",
    stopReason: "interrupted",
    success: false,
    durationMs: 1,
    conversationId: "conv",
  });
  transport.push({ type: "loop_status", status: "idle", activeRunIds: [] });
  await Bun.sleep(0);
  expect(store.snapshot().turnActive).toBe(false);
  expect(store.snapshot().notices[0]?.text).toContain("Interrupted");
  store.close();
  await reading;
});

test("a full turn preserves the Static epoch when history confirms the echo and streamed rows", async () => {
  const transport = connection();
  let approve!: CanUseToolCallback;
  const store = new TerminalSession((callback) => {
    approve = callback;
    return transport.session;
  });
  const epochs = new Set<number>();
  const unsubscribe = store.subscribe(() => epochs.add(store.snapshot().epoch));
  const reading = store.connect();
  await Bun.sleep(0);
  await store.send("Write the file");
  const otid = transport.send.mock.calls[0]?.[1].otid;
  expect(store.snapshot().rows[0]?.key).toBe(`user:otid:${otid}`);
  transport.push({ type: "reasoning", uuid: "r", content: "Inspecting" });
  transport.push({
    type: "tool_call",
    uuid: "c",
    toolCallId: "write",
    toolName: "Write",
    toolInput: {},
  });
  const decision = approve(
    "Write",
    { file_path: "sample.txt", content: "Hello" },
    { toolCallId: "write" },
  );
  const approval = store.snapshot().approvals[0];
  if (!approval) throw new Error("Missing approval");
  store.decide(approval, { behavior: "allow" });
  await decision;
  transport.push({
    type: "tool_result",
    uuid: "tr",
    toolCallId: "write",
    content: "Written",
    isError: false,
  });
  await Bun.sleep(0);
  expect(store.snapshot().turnBytes).toBe(0);
  transport.push({ type: "assistant", uuid: "a", content: "Done." });
  transport.session.listMessages = async () => ({
    messages: [
      { id: "a", message_type: "assistant_message", content: "Done." },
      {
        id: "tr",
        message_type: "tool_return_message",
        tool_call_id: "write",
        tool_return: "Written",
        status: "success",
      },
      {
        id: "c",
        message_type: "tool_call_message",
        tool_call: {
          tool_call_id: "write",
          name: "Write",
          arguments: '{"content":"Hello","file_path":"sample.txt"}',
        },
      },
      { id: "r", message_type: "reasoning_message", reasoning: "Inspecting" },
      {
        id: "persisted",
        otid,
        message_type: "user_message",
        content: [
          {
            type: "text",
            text: "<system-reminder>Runtime metadata</system-reminder>",
          },
          { type: "text", text: "Write the file" },
        ],
      },
    ] as never,
  });
  transport.push({
    type: "result",
    success: true,
    durationMs: 1,
    conversationId: "conv",
  });
  await Bun.sleep(0);
  expect(store.snapshot().rows.map((row) => row.kind)).toEqual([
    "user",
    "reasoning",
    "tool_call",
    "assistant",
  ]);
  expect(store.snapshot().rows[0]?.uuid).toBe("persisted");
  expect(store.snapshot().committed).toBe(4);
  expect([...epochs]).toEqual([0]);
  unsubscribe();
  store.close();
  await reading;
});

test("routes direct model commands through the catalog even for IDs containing slashes", async () => {
  const transport = connection();
  const entry = {
    id: "catalog/model-low",
    handle: "provider/model",
    label: "Test model (low)",
    updateArgs: { reasoning_effort: "low" },
  };
  const high = {
    ...entry,
    id: "catalog/model-high",
    updateArgs: { reasoning_effort: "high" },
  };
  const listModels = mock(async () => ({ entries: [high, entry] }));
  transport.session.listModels = listModels;
  const update = mock<LettaCodeSession["updateModel"]>(async () => ({
    modelId: entry.id,
    modelHandle: entry.handle,
    modelSettings: { reasoning: { reasoning_effort: "low" } },
  }));
  transport.session.updateModel = update;
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  try {
    await Bun.sleep(0);
    await store.send(`/model ${entry.id}`);
    expect(update).toHaveBeenCalledWith({
      modelId: entry.id,
      modelHandle: entry.handle,
    });
    expect(transport.send).not.toHaveBeenCalled();
    expect(store.modelDisplayName).toBe("Test model");
    expect(store.snapshot()).toMatchObject({
      model: entry.handle,
      modelEntry: entry,
      commandOutput: "Model updated to Test model (reasoning effort: low).",
    });
    update.mockResolvedValueOnce({
      modelId: high.id,
      modelHandle: high.handle,
      modelSettings: { reasoning: { reasoning_effort: "high" } },
    });
    await store.selectModel();
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith({
      modelId: high.id,
      modelHandle: high.handle,
    });
    expect(store.snapshot()).toMatchObject({
      modelEntry: high,
      modelEffort: "high",
    });
  } finally {
    store.close();
    await reading;
  }
});

test("parallel tool calls keep their streamed order after history confirms the turn", async () => {
  const transport = connection();
  const store = new TerminalSession(() => transport.session);
  const epochs = new Set<number>();
  const unsubscribe = store.subscribe(() => epochs.add(store.snapshot().epoch));
  const reading = store.connect();
  await Bun.sleep(0);
  const calls = [
    { tool_call_id: "memory", name: "Memory", arguments: '{"path":"ref"}' },
    { tool_call_id: "shell", name: "Bash", arguments: '{"command":"ls"}' },
  ];
  for (const call of calls)
    transport.push({
      type: "tool_call",
      uuid: "c",
      toolCallId: call.tool_call_id,
      toolName: call.name,
      toolInput: JSON.parse(call.arguments),
    });
  for (const call of calls)
    transport.push({
      type: "tool_result",
      uuid: "tr",
      toolCallId: call.tool_call_id,
      content: `${call.name} done`,
      isError: false,
    });
  transport.push({ type: "assistant", uuid: "a", content: "Summary." });
  await Bun.sleep(0);
  const returns = calls.map((call) => ({
    type: "tool",
    status: "success",
    tool_call_id: call.tool_call_id,
    tool_return: `${call.name} done`,
  }));
  transport.session.listMessages = async () => ({
    messages: [
      { id: "a", message_type: "assistant_message", content: "Summary." },
      {
        id: "tr",
        message_type: "tool_return_message",
        status: "success",
        tool_call_id: "memory",
        tool_return: "Memory done",
        tool_returns: returns,
      },
      {
        id: "ar",
        message_type: "approval_response_message",
        approvals: returns,
      },
      {
        id: "c",
        message_type: "approval_request_message",
        tool_call: calls[0],
        tool_calls: calls,
      },
    ] as never,
  });
  transport.push({
    type: "result",
    success: true,
    durationMs: 1,
    conversationId: "conv",
  });
  await Bun.sleep(0);
  expect(
    store
      .snapshot()
      .rows.map((row) => (row.kind === "tool_call" ? row.toolName : row.kind)),
  ).toEqual(["Memory", "Bash", "assistant"]);
  expect(store.snapshot().committed).toBe(3);
  expect([...epochs]).toEqual([0]);
  unsubscribe();
  store.close();
  await reading;
});

test("resumed history restores every parallel tool call with its own result", async () => {
  const transport = connection();
  transport.session.listMessages = async () => ({
    messages: [
      { id: "a", message_type: "assistant_message", content: "Summary." },
      {
        id: "tr",
        message_type: "tool_return_message",
        status: "success",
        tool_call_id: "memory",
        tool_return: "Memory done",
        tool_returns: [
          {
            tool_call_id: "memory",
            status: "success",
            tool_return: "Memory done",
          },
          {
            tool_call_id: "shell",
            status: "error",
            tool_return: "Bash failed",
          },
        ],
      },
      {
        id: "c",
        message_type: "approval_request_message",
        tool_calls: [
          { tool_call_id: "memory", name: "Memory", arguments: "{}" },
          { tool_call_id: "shell", name: "Bash", arguments: "{}" },
        ],
      },
    ] as never,
  });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(
    store
      .snapshot()
      .rows.map((row) =>
        row.kind === "tool_call"
          ? [row.toolName, row.result?.content, row.result?.isError]
          : [row.kind],
      ),
  ).toEqual([
    ["Memory", "Memory done", false],
    ["Bash", "Bash failed", true],
    ["assistant"],
  ]);
  store.close();
  await reading;
});

test("mounts the cold picker immediately, reuses prefetched entries, and forces refresh", async () => {
  const transport = connection();
  const entry = { id: "initial", handle: "provider/model", label: "Initial" };
  const catalog = Promise.withResolvers<{ entries: (typeof entry)[] }>();
  const listModels = mock(() => catalog.promise);
  transport.session.listModels = listModels;
  const fresh = { ...entry, id: "fresh", label: "Fresh" };
  const sendCommand = mock(async () => ({
    type: "list_models_response",
    success: true,
    entries: [fresh],
  }));
  Object.assign(transport.session, { sendCommand });
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  try {
    await Bun.sleep(0);
    expect(listModels).toHaveBeenCalledTimes(1);
    void store.send("/model");
    expect(store.snapshot().picker).toMatchObject({
      kind: "model",
      loading: true,
    });
    catalog.resolve({ entries: [entry] });
    await Bun.sleep(0);
    expect(store.snapshot().picker).toMatchObject({
      loading: false,
      models: [entry],
    });
    store.closePicker();
    void store.send("/model");
    expect(store.snapshot().picker).toMatchObject({
      loading: false,
      models: [entry],
    });
    expect(listModels).toHaveBeenCalledTimes(1);
    await store.refreshModelPicker();
    expect(sendCommand).toHaveBeenCalledWith(
      { type: "list_models", force: true },
      { responseType: "list_models_response" },
    );
    expect(store.snapshot().picker).toMatchObject({
      loading: false,
      models: [fresh],
    });
    store.closePicker();
    void store.send("/model");
    expect(store.snapshot().picker?.models).toEqual([fresh]);
  } finally {
    store.close();
    await reading;
  }
});

test("dismisses the model picker and shows pending feedback before the update completes", async () => {
  const transport = connection();
  const entry = { id: "model", handle: "provider/model", label: "Test model" };
  transport.session.listModels = async () => ({ entries: [entry] });
  const response =
    Promise.withResolvers<
      Awaited<ReturnType<LettaCodeSession["updateModel"]>>
    >();
  transport.session.updateModel = () => response.promise;
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  try {
    await Bun.sleep(0);
    await store.send("/model");
    const selection = store.selectModel({ entry, handle: entry.handle });
    expect(store.snapshot().picker).toBeUndefined();
    expect(store.snapshot().commandOutput).toBe(
      "Switching model to Test model…",
    );
    response.resolve({ modelId: entry.id, modelHandle: entry.handle });
    await selection;
    expect(store.snapshot().commandOutput).toBe("Model updated to Test model.");
  } finally {
    store.close();
    await reading;
  }
});

test("embedded first turn waits for permission mode acknowledgement", async () => {
  const transport = connection();
  let acknowledge!: () => void;
  const gate = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const change = mock(async () => {});
  transport.session.getDeviceStatus = async () => {
    await gate;
    return { permissionMode: "strict" } as never;
  };
  transport.session.changeDeviceState = change;
  const store = new TerminalSession(
    () => transport.session,
    undefined,
    undefined,
    undefined,
    () => "strict",
  );
  const connectionTask = store.connect();
  await Bun.sleep(0);
  expect(change).toHaveBeenCalledWith({ permissionMode: "strict" });
  await store.send("early");
  expect(transport.send).not.toHaveBeenCalled();
  acknowledge();
  await Bun.sleep(0);
  await store.send("ready");
  expect(transport.send).toHaveBeenCalledTimes(1);
  store.close();
  await connectionTask;
});

test("a later resume picker survives conversation creation and reconnect", async () => {
  const first = connection().session;
  Object.defineProperty(first, "agentId", { value: "agent-test" });
  const second = connection().session;
  let create!: (value: { id: string }) => void;
  const created = new Promise<{ id: string }>((resolve) => {
    create = resolve;
  });
  let ready!: () => void;
  const connected = new Promise<void>((resolve) => {
    ready = resolve;
  });
  second.ready = async () => {
    await connected;
    return { agentId: "agent-test", conversationId: "next", model: undefined };
  };
  const store = new TerminalSession(
    (_approve, target) => (target ? second : first),
    { conversations: { create: () => created } } as never,
  );
  void store.connect();
  await Bun.sleep(0);
  await store.send("/agents");
  const switching = store.send("/new");
  await store.send("/resume");
  const picker = store.snapshot().picker;
  expect(picker?.kind).toBe("resume");
  create({ id: "next" });
  await switching;
  expect(store.snapshot().status).toBe("connecting");
  expect(store.snapshot().picker).toBe(picker);
  store.closePicker();
  await store.send("/resume");
  const reopened = store.snapshot().picker;
  expect(reopened?.kind).toBe("resume");
  ready();
  await Bun.sleep(0);
  expect(store.snapshot().status).toBe("online");
  expect(store.snapshot().picker).toBe(reopened);
  store.close();
});
