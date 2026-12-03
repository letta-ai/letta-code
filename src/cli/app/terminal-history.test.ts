import { expect, test } from "bun:test";
import { connection } from "@/test-utils/terminal-session-connection";
import { TerminalSession } from "./terminal-session";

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

test("separate parallel calls sharing history envelopes survive rebase and resume", async () => {
  const calls = ["first", "second"].map((id) => ({
    tool_call_id: id,
    name: id,
    arguments: "{}",
  }));
  const messages = [
    { id: "r", message_type: "reasoning_message", reasoning: "Inspect both." },
    ...calls.map((call) => ({
      id: "c",
      message_type: "tool_call_message",
      tool_call: call,
    })),
    ...calls.map((call) => ({
      id: "tr",
      message_type: "tool_return_message",
      tool_call_id: call.tool_call_id,
      tool_return: "done",
      status: "success",
    })),
    { id: "a", message_type: "assistant_message", content: "Summary." },
  ].reverse();
  for (const resume of [false, true]) {
    const transport = connection();
    const store = new TerminalSession(() => transport.session);
    const history = async () => ({ messages: messages as never });
    if (resume) transport.session.listMessages = history;
    const reading = store.connect();
    const order = () =>
      store
        .snapshot()
        .rows.map((row) =>
          row.kind === "tool_call" ? row.toolCallId : row.kind,
        );
    try {
      await Bun.sleep(0);
      if (!resume) {
        transport.push({
          type: "reasoning",
          uuid: "r",
          content: "Inspect both.",
        });
        for (const call of calls)
          transport.push({
            type: "tool_call",
            uuid: "c",
            toolCallId: call.tool_call_id,
            toolName: call.name,
            toolInput: {},
          });
        transport.push({ type: "assistant", uuid: "a", content: "Summary." });
        await Bun.sleep(0);
        expect(order()).toEqual(["reasoning", "first", "second", "assistant"]);
        transport.session.listMessages = history;
        transport.push({
          type: "result",
          success: true,
          durationMs: 1,
          conversationId: "conv",
        });
        await Bun.sleep(0);
      }
      expect(order()).toEqual(["reasoning", "first", "second", "assistant"]);
      expect(
        store
          .snapshot()
          .rows.filter(
            (row) => row.kind === "tool_call" && row.result?.content === "done",
          ),
      ).toHaveLength(2);
    } finally {
      store.close();
      await reading;
    }
  }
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

test("a partial history page cannot move streamed reasoning and tools below their reply", async () => {
  const transport = connection();
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  try {
    await Bun.sleep(0);
    transport.push({ type: "reasoning", uuid: "r", content: "Compare both." });
    for (const id of ["first", "second"])
      transport.push({
        type: "tool_call",
        uuid: "c",
        toolCallId: id,
        toolName: "Bash",
        toolInput: {},
      });
    transport.push({ type: "assistant", uuid: "a", content: "Summary." });
    await Bun.sleep(0);
    const streamed = store.snapshot().rows.map((row) => row.key);
    transport.session.listMessages = async () => ({
      messages: [
        { id: "a", message_type: "assistant_message", content: "Summary." },
        { id: "u", message_type: "user_message", content: "Earlier prompt" },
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
      "tool_call",
      "assistant",
    ]);
    expect(
      store
        .snapshot()
        .rows.slice(1)
        .map((row) => row.key),
    ).toEqual(streamed);
  } finally {
    store.close();
    await reading;
  }
});

test("a return-only history entry does not move a streamed tool below the reply", async () => {
  const transport = connection();
  const store = new TerminalSession(() => transport.session);
  const reading = store.connect();
  const order = () =>
    store
      .snapshot()
      .rows.map((row) =>
        row.kind === "tool_call" ? row.toolCallId : row.kind,
      );

  try {
    await Bun.sleep(0);
    transport.push({ type: "reasoning", uuid: "r", content: "Compare both." });
    for (const id of ["first", "second"]) {
      transport.push({
        type: "tool_call",
        uuid: id,
        toolCallId: id,
        toolName: "Read",
        toolInput: {},
      });
    }
    transport.push({ type: "assistant", uuid: "a", content: "Summary." });
    transport.push({
      type: "tool_result",
      uuid: "tr",
      toolCallId: "second",
      content: "done",
      isError: false,
    });
    await Bun.sleep(0);
    expect(order()).toEqual(["reasoning", "first", "second", "assistant"]);

    transport.session.listMessages = async () => ({
      messages: [
        {
          id: "tr",
          date: "2026-01-01T00:00:01Z",
          message_type: "tool_return_message",
          tool_call_id: "second",
          tool_return: "persisted result",
          status: "success",
        },
        {
          id: "a",
          date: "2026-01-01T00:00:00Z",
          message_type: "assistant_message",
          content: "Summary.",
        },
      ],
    });
    transport.push({
      type: "result",
      success: true,
      durationMs: 1,
      conversationId: "conv",
    });
    await Bun.sleep(0);

    expect(order()).toEqual(["reasoning", "first", "second", "assistant"]);
    expect(store.snapshot().rows[2]).toMatchObject({
      result: { content: "persisted result" },
    });
  } finally {
    store.close();
    await reading;
  }
});
