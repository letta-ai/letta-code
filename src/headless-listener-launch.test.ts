import { expect, jest, mock, spyOn, test } from "bun:test";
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
import { resolveListenerLaunchTarget } from "./headless-environment-response";
import {
  cancelListenerInput,
  launchListenerConversation,
  stopAcceptedListenerConversation,
} from "./headless-listener-launch";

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
  const commands: (WsProtocolCommand | { type: "ping" })[] = [];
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
      const command = JSON.parse(raw) as (typeof commands)[number];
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
test("Status WebSocket pings and expires after the last pong", () => {
  const wire = transport();
  const disconnected = mock();
  wire.client.onDisconnect(disconnected);
  jest.useFakeTimers();
  try {
    wire.client.startStatusHeartbeat();
    jest.advanceTimersByTime(40_000);
    expect(wire.commands).toEqual([{ type: "ping" }, { type: "ping" }]);
    wire.emit({ type: "pong" });
    jest.advanceTimersByTime(44_000);
    expect(disconnected).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(wire.client.socket.readyState).toBe(3);
  } finally {
    wire.client.close();
    jest.useRealTimers();
  }
});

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

test.each(["", "named computer", "cloud"])(
  "routes a detached conversation without adopting its parent identity (%j)",
  async (selector) => {
    const conversationScope = { ...scope, agent_id: null };
    const environment = {
      id: "connection-target",
      connectionId: "conn-target",
      connectionName: selector,
      organizationId: "org-fixture",
      deviceId: "device-fixture",
      podId: null,
      connectedAt: null,
      lastHeartbeat: null,
      lastSeenAt: 0,
      firstSeenAt: 0,
    };
    const remote = { connectionId: "conn-target", environment };
    const resolveComputer = mock(async () => remote);
    const resolveCloudSandbox = mock(async () => remote);
    const target = await resolveListenerLaunchTarget({
      selector,
      agentId: "agent-parent",
      conversationId: scope.conversation_id,
      inheritedConnectionId: "conn-target",
      resolveComputer,
      resolveCloudSandbox,
    });
    if ("error" in target) throw new Error(target.error);
    if (selector === "cloud") {
      expect(resolveCloudSandbox).toHaveBeenCalledWith("agent-parent", {
        conversationId: scope.conversation_id,
      });
    } else if (selector) {
      expect(resolveComputer).toHaveBeenCalledWith(selector);
    }
    const wire = transport(true, conversationScope);
    const result = await launchListenerConversation(
      {
        connectionId: target.connectionId,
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
  },
);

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
