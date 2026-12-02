import { expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import { createAppServerClient } from "@/app-server-client";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import * as enqueueApi from "@/backend/api/conversation-enqueue";
import { ApiRequestError } from "@/backend/api/request";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";
import { registerLocalSubagentStop } from "@/tools/impl/subagent-stop-bridge";
import type {
  AgentRuntimeScope,
  ConversationRuntimeScope,
  LoopState,
  WsProtocolCommand,
} from "@/types/protocol_v2";
import {
  cancelListenerInput,
  launchListenerConversation,
  listenerControlUrl,
  stopAcceptedListenerConversation,
} from "./headless-listener-launch";
import { buildHeadlessSenderReminder } from "./headless-message-sender";

const scope: AgentRuntimeScope = {
  agent_id: "agent-child",
  conversation_id: "conv-child",
  acting_user_id: "user-parent",
};
const scopes = [scope, { ...scope, agent_id: null }];
const settings: RuntimeExecutionSettings = {
  parent_agent_id: "agent-parent",
  allowed_tools: ["Read"],
  disallowed_tools: ["Write"],
  disable_memory_guard: false,
  max_turns: 10,
};
function transport(
  supportsSettings = true,
  runtimeScope: ConversationRuntimeScope = scope,
) {
  const commands: WsProtocolCommand[] = [];
  let socket!: Socket;
  class Socket extends EventEmitter {
    readyState = 1;
    constructor() {
      super();
      socket = this;
    }
    close() {
      this.readyState = 3;
      this.emit("close");
    }
    send(raw: string) {
      const command = JSON.parse(raw) as WsProtocolCommand;
      commands.push(command);
      if (command.type === "runtime_start")
        emit({
          type: "runtime_start_response",
          request_id: command.request_id,
          success: true,
          runtime: runtimeScope,
          agent: null,
          conversation: null,
          created: { agent: false, conversation: false },
          ...(supportsSettings
            ? { execution_settings: command.execution_settings }
            : {}),
        });
      if (command.type === "sync")
        emit({
          type: "sync_response",
          request_id: command.request_id,
          runtime: runtimeScope,
          success: true,
        });
      if (command.type === "abort_message")
        emit({
          type: "abort_message_response",
          request_id: command.request_id,
          runtime: runtimeScope,
          success: true,
          aborted: true,
        });
    }
  }
  const emit = (message: object) =>
    socket.emit("message", JSON.stringify(message));
  const client = createAppServerClient({
    url: "ws://listener.test",
    WebSocket: Socket,
    requestTimeoutMs: 100,
  });
  return { client, emit, commands };
}
function loop(clientMessageId: string, active = true): LoopState {
  return {
    status: active ? "EXECUTING_CLIENT_SIDE_TOOL" : "WAITING_ON_INPUT",
    active_run_ids: active ? ["run-own"] : [],
    executing_tool_call_ids: [],
    client_message_ids_by_run_id: {
      "run-other": ["another-message"],
      "run-own": [clientMessageId],
    },
  };
}
function receipt(clientMessageId: string): EnqueueReceipt {
  return {
    status: "queued",
    agent_id: scope.agent_id,
    conversation_id: scope.conversation_id,
    client_message_id: clientMessageId,
    workflow_id: "wf",
    super_run_id: "sr",
  };
}
const backend = {
  retrieveRun: async (id: string) =>
    ({ id, status: "completed", stop_reason: "end_turn" }) as Run,
};

test("listener resume keeps conversation identity separate from its parent", async () => {
  const conversationScope = { ...scope, agent_id: null };
  const wire = transport(true, conversationScope);
  const result = await launchListenerConversation(
    {
      connectionId: "conn-target",
      scope: conversationScope,
      parentAgentId: "agent-parent",
      content: "Continue the previous turn.",
      backend,
      settings,
      mode: "standard",
      noWait: true,
    },
    {
      client: wire.client,
      enqueue: async (input) => {
        expect(wire.commands[0]).toMatchObject({
          type: "runtime_start",
          conversation_id: scope.conversation_id,
        });
        expect(wire.commands[0]).not.toHaveProperty("agent_id");
        expect(input.agentId).toBe("agent-parent");
        return {
          ...receipt(input.clientMessageId),
          agent_id: input.agentId ?? null,
        };
      },
    },
  );
  expect(result).toMatchObject({
    status: "queued",
    receipt: {
      agent_id: null,
      parent_agent_id: "agent-parent",
      conversation_id: scope.conversation_id,
      connection_id: "conn-target",
    },
  });
});

test.each([
  { content: "hello" },
  {
    content: [
      {
        type: "text" as const,
        text: buildHeadlessSenderReminder(true, undefined, {
          LETTA_PARENT_AGENT_ID: "agent-parent",
          LETTA_PARENT_CONVERSATION_ID: "conv-parent",
        }),
      },
      { type: "text" as const, text: "hello" },
    ],
  },
])("listener enqueue preserves sender: %j", async ({ content }) => {
  const wire = transport();
  const onMessage = mock(() => {});
  const result = await launchListenerConversation(
    {
      connectionId: "conn-target",
      scope,
      content: typeof content === "string" ? content : [...content],
      backend,
      settings,
      cwd: "/workspace",
      mode: "standard",
      onMessage,
    },
    {
      client: wire.client,
      enqueue: async (input) => {
        expect(wire.commands[0]).toMatchObject({
          type: "runtime_start",
          cwd: "/workspace",
          execution_settings: settings,
        });
        expect(input).toMatchObject({
          computer: "conn-target",
          actingUserId: "user-parent",
          content,
        });
        wire.emit({
          type: "update_loop_status",
          runtime: scope,
          loop_status: loop(input.clientMessageId),
        });
        wire.emit({
          type: "update_queue",
          runtime: scope,
          queue: [],
        });
        wire.emit({
          type: "stream_delta",
          runtime: scope,
          delta: {
            type: "message",
            message_type: "usage_statistics",
            run_ids: ["run-own"],
            prompt_tokens: 10,
            completion_tokens: 3,
            total_tokens: 13,
            step_count: 1,
          },
        });
        wire.emit({
          type: "stream_delta",
          runtime: { ...scope, conversation_id: "other" },
          delta: {
            type: "message",
            message_type: "usage_statistics",
            total_tokens: 999,
          },
        });
        wire.emit({
          type: "update_loop_status",
          runtime: scope,
          loop_status: loop(input.clientMessageId, false),
        });
        wire.emit({
          type: "turn_finished",
          runtime: scope,
          turn_id: "turn-own",
          run_id: "run-own",
          stop_reason: "end_turn",
          usage: { total_tokens: 13, step_count: 1 },
        });
        return receipt(input.clientMessageId);
      },
      listRunMessages: async (id) => {
        expect(id).toBe("run-own");
        return [
          {
            id: "message-final",
            message_type: "assistant_message",
            date: "2026-09-12T00:00:00Z",
            content: "done",
            seq_id: 1,
          },
        ] as Message[];
      },
    },
  );
  expect(result).toMatchObject({
    text: "done",
    runIds: ["run-own"],
    usage: { total_tokens: 13, step_count: 1 },
  });
  expect(onMessage).toHaveBeenCalledTimes(1);
  expect(wire.commands.some((command) => command.type === "input")).toBe(false);
});

test("an older listener cannot silently discard child restrictions", async () => {
  const wire = transport(false);
  const enqueue = mock(async (input: { clientMessageId: string }) =>
    receipt(input.clientMessageId),
  );
  await expect(
    launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "hello",
        backend,
        settings,
        mode: "standard",
      },
      { client: wire.client, enqueue },
    ),
  ).rejects.toThrow("does not support scoped CLI launch settings");
  expect(enqueue).not.toHaveBeenCalled();
});

test("queued CLI cancellation uses the existing dequeue API, never aborts the turn ahead", async () => {
  const wire = transport();
  const controller = new AbortController();
  const dequeue = mock(async (input: { clientMessageId: string }) => ({
    client_message_id: input.clientMessageId,
    status: "dequeued" as const,
  }));
  await expect(
    launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "hello",
        backend,
        settings,
        mode: "standard",
        signal: controller.signal,
      },
      {
        client: wire.client,
        dequeue,
        enqueue: async (input) => {
          controller.abort();
          return receipt(input.clientMessageId);
        },
      },
    ),
  ).rejects.toThrow("execution cancelled");
  expect(dequeue).toHaveBeenCalledTimes(1);
  expect(
    wire.commands.some((command) => command.type === "abort_message"),
  ).toBe(false);
});

test.each(scopes)("cancels only the requested input: %j", async (scope) => {
  const wire = transport(true, scope);
  const dequeue = async (input: { agentId: string }) => {
    expect(input.agentId).toBe(scope.agent_id ?? "agent-parent");
    return { client_message_id: "own", status: "too_late" as const };
  };
  try {
    expect(
      await cancelListenerInput({
        client: wire.client,
        scope,
        parentAgentId: "agent-parent",
        clientMessageId: "own",
        dequeue,
        readState: () => ({ loop: loop("someone-else"), cancelled: false }),
      }),
    ).toBe(false);
    expect(
      wire.commands.some((command) => command.type === "abort_message"),
    ).toBe(false);
    expect(
      await cancelListenerInput({
        client: wire.client,
        scope,
        parentAgentId: "agent-parent",
        clientMessageId: "own",
        dequeue,
        readState: () => ({ loop: loop("own"), cancelled: false }),
      }),
    ).toBe(true);
    expect(wire.commands.at(-1)).toMatchObject({
      type: "abort_message",
      runtime: scope,
      run_id: "run-own",
    });
  } finally {
    wire.client.close();
  }
});

test("control URL uses the existing authenticated status relay without URL credentials", () => {
  expect(listenerControlUrl("https://api.example.test", "conn-1", scope)).toBe(
    "wss://api.example.test/v1/environments/conn-1/status/ws?agentId=agent-child&conversationId=conv-child",
  );
});

test("a completed backend run cannot hide the listener's max-turn stop", async () => {
  const wire = transport();
  await expect(
    launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "hello",
        backend,
        settings,
        mode: "standard",
      },
      {
        client: wire.client,
        enqueue: async (input) => {
          wire.emit({
            type: "update_loop_status",
            runtime: scope,
            loop_status: loop(input.clientMessageId, false),
          });
          wire.emit({
            type: "turn_finished",
            runtime: scope,
            turn_id: "turn-own",
            run_id: "run-own",
            stop_reason: "max_steps",
          });
          return receipt(input.clientMessageId);
        },
        listRunMessages: async () =>
          [
            {
              id: "message-final",
              message_type: "assistant_message",
              date: "2026-09-12T00:00:00Z",
              content: "done",
            },
          ] as Message[],
      },
    ),
  ).rejects.toThrow("max_steps");
});

function pendingRead() {
  let started!: () => void;
  let reject!: (reason?: unknown) => void;
  let aborted = false;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  return {
    entered,
    get aborted() {
      return aborted;
    },
    async read<T>(signal?: AbortSignal | null): Promise<T> {
      return new Promise<T>((_resolve, fail) => {
        reject = fail;
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            fail(signal.reason);
          },
          { once: true },
        );
        started();
      });
    },
    release() {
      reject(new Error("fixture cleanup"));
    },
  };
}

test.each([false, true])(
  "listener failure before any run reports available detail (detail present: %s)",
  async (hasDetail) => {
    const wire = transport();
    await expect(
      launchListenerConversation(
        {
          connectionId: "conn-target",
          scope,
          content: "hello",
          settings,
          mode: "standard",
          backend,
        },
        {
          client: wire.client,
          enqueue: async (input) => receipt(input.clientMessageId),
          latestSuperRun: async () => ({
            id: "sr",
            status: "ERR",
            cancelled_at: null,
            errored_at: "now",
            completed_at: null,
            ...(hasDetail
              ? {
                  error: {
                    code: "delivery_failed",
                    message: "Listener unavailable",
                  },
                }
              : {}),
          }),
        },
      ),
    ).rejects.toThrow(
      hasDetail
        ? /^Accepted send sr failed before a run was observed: Listener unavailable$/
        : /^Accepted send sr failed before a run was observed$/,
    );
  },
);

test.each(["run", "messages", "super-run"] as const)(
  "cancel interrupts a pending %s read without aborting cancellation requests",
  async (stage) => {
    const wire = transport();
    const stop = new AbortController();
    const pending = pendingRead();
    const dequeue = mock(
      async (input: { clientMessageId: string }, signal?: AbortSignal) => {
        expect(signal?.aborted).toBe(false);
        expect(signal).not.toBe(stop.signal);
        if (stage === "messages") throw new Error("cancel request reached");
        return {
          client_message_id: input.clientMessageId,
          status:
            stage === "run" ? ("too_late" as const) : ("dequeued" as const),
        };
      },
    );
    const launch = launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "hello",
        settings,
        mode: "standard",
        signal: stop.signal,
        backend: {
          retrieveRun: (id, options) =>
            stage === "run"
              ? pending.read<Run>(options?.signal)
              : backend.retrieveRun(id),
        },
      },
      {
        client: wire.client,
        dequeue,
        enqueue: async (input) => {
          if (stage !== "super-run")
            wire.emit({
              type: "update_loop_status",
              runtime: scope,
              loop_status: loop(input.clientMessageId, stage === "run"),
            });
          if (stage === "messages")
            wire.emit({
              type: "turn_finished",
              runtime: scope,
              turn_id: "turn-own",
              run_id: "run-own",
              stop_reason: "end_turn",
            });
          return receipt(input.clientMessageId);
        },
        latestSuperRun: (_id, signal) => pending.read(signal),
        listRunMessages: (_id, signal) => pending.read(signal),
      },
    );
    try {
      await pending.entered;
      stop.abort();
      expect(pending.aborted).toBe(true);
      await expect(launch).rejects.toThrow(
        stage === "messages" ? "cancel request reached" : "execution cancelled",
      );
      expect(dequeue).toHaveBeenCalledTimes(1);
      expect(wire.commands.some((c) => c.type === "abort_message")).toBe(
        stage === "run",
      );
      expect(wire.commands.some((c) => c.type === "input")).toBe(false);
    } finally {
      pending.release();
      await launch.catch(() => {});
    }
  },
);

test.each(["run", "messages", "super-run"] as const)(
  "the overall wait deadline interrupts a pending %s read without cancelling remote work",
  async (stage) => {
    const wire = transport();
    const deadline = new AbortController();
    const pending = pendingRead();
    const dequeue = mock(async () => ({
      client_message_id: "own",
      status: "dequeued" as const,
    }));
    const launch = launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "hello",
        settings,
        mode: "standard",
        backend: {
          retrieveRun: (id, options) =>
            stage === "run"
              ? pending.read<Run>(options?.signal)
              : backend.retrieveRun(id),
        },
      },
      {
        client: wire.client,
        dequeue,
        waitDeadline: deadline.signal,
        enqueue: async (input) => {
          if (stage !== "super-run")
            wire.emit({
              type: "update_loop_status",
              runtime: scope,
              loop_status: loop(input.clientMessageId, stage === "run"),
            });
          if (stage === "messages")
            wire.emit({
              type: "turn_finished",
              runtime: scope,
              turn_id: "turn-own",
              run_id: "run-own",
              stop_reason: "end_turn",
            });
          return receipt(input.clientMessageId);
        },
        latestSuperRun: (_id, signal) => pending.read(signal),
        listRunMessages: (_id, signal) => pending.read(signal),
      },
    );
    try {
      await pending.entered;
      deadline.abort(new Error("wait deadline"));
      expect(pending.aborted).toBe(true);
      await expect(launch).rejects.toThrow("execution may still be running");
      expect(dequeue).not.toHaveBeenCalled();
      expect(
        wire.commands.some(
          (c) => c.type === "abort_message" || c.type === "input",
        ),
      ).toBe(false);
    } finally {
      pending.release();
      await launch.catch(() => {});
    }
  },
);

test("initial assignment identity survives enqueue without leaking into later launches", async () => {
  const submitted: string[] = [];
  for (const clientMessageId of [
    "assignment:initial-input",
    undefined,
    undefined,
  ]) {
    const wire = transport();
    const result = await launchListenerConversation(
      {
        connectionId: "conn-target",
        scope,
        content: "work",
        clientMessageId,
        backend,
        settings,
        mode: "standard",
        noWait: true,
      },
      {
        client: wire.client,
        enqueue: async (input) => {
          submitted.push(input.clientMessageId);
          return receipt(input.clientMessageId);
        },
      },
    );
    expect(result).toMatchObject({
      status: "queued",
      receipt: { client_message_id: submitted.at(-1) },
    });
    expect(wire.commands[0]).not.toHaveProperty("client_message_id");
    expect(wire.commands[0]).not.toMatchObject({
      request_id: submitted.at(-1),
    });
    expect(settings).not.toHaveProperty("client_message_id");
  }
  expect(submitted[0]).toBe("assignment:initial-input");
  for (const id of submitted.slice(1)) {
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
  expect(new Set(submitted).size).toBe(3);
});

test("noWait returns a receipt for a tracked Agent launch", async () => {
  const wire = transport();
  const retrieveRun = mock(backend.retrieveRun);
  const listRunMessages = mock(async () => [] as Message[]);
  const result = await launchListenerConversation(
    {
      connectionId: "conn-target",
      scope,
      content: "hello",
      backend: { retrieveRun },
      settings,
      mode: "standard",
      noWait: true,
    },
    {
      client: wire.client,
      enqueue: async (input) => receipt(input.clientMessageId),
      listRunMessages,
    },
  );
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected queued");
  expect(result.receipt).toMatchObject({
    status: "queued",
    conversation_id: "conv-child",
    super_run_id: "sr",
  });
  expect(retrieveRun).not.toHaveBeenCalled();
  expect(listRunMessages).not.toHaveBeenCalled();
});

test("subagent identity does not make an ordinary CLI launch return early", async () => {
  const wire = transport();
  const executionSettings = { ...settings, agent_role: "subagent" as const };
  const result = await launchListenerConversation(
    {
      connectionId: "conn-target",
      scope,
      content: "hello",
      backend,
      settings: executionSettings,
      mode: "standard",
    },
    {
      client: wire.client,
      enqueue: async (input) => {
        wire.emit({
          type: "update_loop_status",
          runtime: scope,
          loop_status: loop(input.clientMessageId, false),
        });
        wire.emit({
          type: "turn_finished",
          runtime: scope,
          run_id: "run-own",
          stop_reason: "end_turn",
        });
        return receipt(input.clientMessageId);
      },
      listRunMessages: async () =>
        [
          {
            id: "message-final",
            date: "now",
            message_type: "assistant_message",
            content: "Done",
          },
        ] as Message[],
    },
  );
  expect(result).toMatchObject({ status: "completed", text: "Done" });
});

test("an accepted turn missing from the queue still reaches its owning listener stop", async () => {
  const dequeue = spyOn(
    enqueueApi,
    "dequeueConversationMessage",
  ).mockRejectedValue(new ApiRequestError("Queue message not found", 404, ""));
  const stopped = mock(
    async (
      command: import("@/types/subagent-protocol").SubagentStopCommand,
    ) => ({
      type: "subagent_stop_response" as const,
      request_id: command.request_id,
      runtime: command.runtime,
      agent_id: command.agent_id,
      success: true,
      stopped: true,
      cleanup_confirmed: true,
    }),
  );
  const unregister = registerLocalSubagentStop("conn-stop-test", stopped);
  try {
    const accepted = {
      ...receipt("accepted-message"),
      connection_id: "conn-stop-test",
    };
    await stopAcceptedListenerConversation(accepted);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(stopped.mock.calls[0]?.[0]).toMatchObject({
      type: "subagent_stop",
      client_message_id: "accepted-message",
      conversation: { agent_id: "agent-child", conversation_id: "conv-child" },
    });
    for (const status of [403, 500]) {
      dequeue.mockRejectedValue(
        new ApiRequestError("Queue request failed", status, ""),
      );
      await expect(stopAcceptedListenerConversation(accepted)).rejects.toThrow(
        "Queue request failed",
      );
    }
    expect(stopped).toHaveBeenCalledTimes(1);
  } finally {
    unregister();
    dequeue.mockRestore();
  }
});
