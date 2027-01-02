import { expect, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { INTERRUPT_RECOVERY_ALERT } from "@/agent/prompt-assets";
import { __testSetBackend } from "@/backend";
import {
  createAssistantMessageStream,
  type HeadlessTurnExecutor,
} from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local/local-backend";
import { TestDirectory } from "@/test-utils/test-fs";
import { handleAbortMessageInput } from "./control-inputs";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { populateInterruptQueue } from "./interrupts";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type { ListenerTransport } from "./transport";
import { consumeTurnRecoveryInput } from "./turn-setup";
import { finishListenerTurn } from "./turn-terminal";
import type { StartListenerOptions } from "./types";

class PendingThenSuccessfulExecutor implements HeadlessTurnExecutor {
  executions = 0;

  async execute(): Promise<Stream<LettaStreamingResponse>> {
    this.executions += 1;
    if (this.executions > 1) {
      return createAssistantMessageStream({
        content: [{ type: "text", text: "follow-up completed" }],
      });
    }

    const controller = new AbortController();
    return {
      controller,
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((_resolve, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => reject(new DOMException("interrupted", "AbortError")),
            { once: true },
          );
        });
      },
    } as unknown as Stream<LettaStreamingResponse>;
  }
}

const socket: ListenerTransport = {
  kind: "local",
  bufferedAmount: 0,
  isOpen: () => true,
  send: () => {},
};

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(message);
    await Bun.sleep(5);
  }
}

async function exerciseCancellation(withAgentOwner: boolean): Promise<void> {
  const directory = new TestDirectory();
  const executor = new PendingThenSuccessfulExecutor();
  const backend = new LocalBackend({
    storageDir: directory.path,
    memfsEnabled: false,
    executor,
  });
  __testSetBackend(backend);
  const listener = createRuntime();
  setActiveRuntime(listener);

  let conversationId: string | null = null;
  try {
    const agent = withAgentOwner
      ? await backend.createAgent({
          name: "abort comparator",
          model: "openai/gpt-5.6-luna",
          system: "Cancellation test",
          tools: [],
          include_base_tools: false,
        } as never)
      : null;
    const conversation = withAgentOwner
      ? await backend.createConversation({ agent_id: agent?.id } as never)
      : await backend.createEphemeralConversation({
          model: "openai/gpt-5.6-luna",
          system: "Cancellation test",
        });
    conversationId = conversation.id;
    const stream = await backend.createConversationMessageStream(
      conversation.id,
      {
        messages: [{ role: "user", content: "wait until interrupted" }],
      } as never,
    );
    const streamResult = (async () => {
      try {
        for await (const _chunk of stream) {
        }
        return "completed";
      } catch (error) {
        return error instanceof Error ? error.name : "error";
      }
    })();

    const runtime = getOrCreateScopedRuntime(
      listener,
      agent?.id ?? null,
      conversation.id,
    );
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: directory.path,
    });
    runtime.turnLifecycle.setRunId(lease, "local-run-1");

    expect(
      await handleAbortMessageInput(listener, {
        command: {
          type: "abort_message",
          runtime: {
            agent_id: agent?.id ?? null,
            conversation_id: conversation.id,
          },
          run_id: "local-run-1",
        },
        socket,
        opts: {} as StartListenerOptions,
        processQueuedTurn: async () => {},
      }),
    ).toBe(true);
    expect(lease.signal.aborted).toBe(true);

    finishListenerTurn(runtime, lease, {
      stopReason: "cancelled",
      socket,
      agentId: agent?.id ?? null,
      conversationId: conversation.id,
    });
    expect(runtime.turnLifecycle.kind).toBe("cancelling");

    await waitFor(
      async () =>
        (
          (await backend.retrieveRun("local-run-1")) as unknown as {
            status: string;
          }
        ).status === "cancelled",
      "backend run did not settle as cancelled",
    );
    await waitFor(
      () => runtime.turnLifecycle.kind === "idle",
      "turn lifecycle did not settle after backend cancellation",
    );
    expect(await streamResult).toBe("AbortError");
    expect(await backend.retrieveRun("local-run-1")).toMatchObject({
      status: "cancelled",
      stop_reason: "cancelled",
    });

    const resume = () =>
      consumeTurnRecoveryInput(runtime, agent?.id ?? null, conversation.id)
        .messagesToSend;
    expect(resume()).toEqual([
      expect.objectContaining({
        role: "user",
        content: INTERRUPT_RECOVERY_ALERT,
      }),
    ]);
    expect(resume()).toEqual([]);

    const followUp = await backend.createConversationMessageStream(
      conversation.id,
      {
        messages: [{ role: "user", content: "continue" }],
      } as never,
    );
    for await (const _chunk of followUp) {
    }
    expect(await backend.retrieveRun("local-run-2")).toMatchObject({
      status: "completed",
      stop_reason: "end_turn",
    });
    expect(executor.executions).toBe(2);
  } finally {
    if (conversationId) {
      await backend.cancelConversation(conversationId);
    }
    setActiveRuntime(null);
    __testSetBackend(null);
    directory.cleanup();
  }
}

test("abort cancels the exact agent_id:null conversation run and permits a follow-up", async () => {
  await exerciseCancellation(false);
});

test("abort preserves run-scoped cancellation for an agent-owned conversation", async () => {
  await exerciseCancellation(true);
});

test("conversation-scoped run cancellation cannot select another conversation's run", async () => {
  const directory = new TestDirectory();
  const backend = new LocalBackend({
    storageDir: directory.path,
    memfsEnabled: false,
    executor: new PendingThenSuccessfulExecutor(),
  });
  let firstConversationId: string | null = null;
  let secondConversationId: string | null = null;
  try {
    const first = await backend.createEphemeralConversation({
      model: "openai/gpt-5.6-luna",
      system: "First conversation",
    });
    const second = await backend.createEphemeralConversation({
      model: "openai/gpt-5.6-luna",
      system: "Second conversation",
    });
    firstConversationId = first.id;
    secondConversationId = second.id;
    await backend.createConversationMessageStream(first.id, {
      messages: [{ role: "user", content: "wait" }],
    } as never);
    await backend.createConversationMessageStream(second.id, {
      messages: [{ role: "user", content: "complete later" }],
    } as never);

    const mismatchedCancellation = (await backend.cancelConversationRun(
      first.id,
      "local-run-2",
    )) as unknown as Record<string, string>;
    expect(mismatchedCancellation).toEqual({ "local-run-2": "failed" });
    expect(await backend.retrieveRun("local-run-1")).toMatchObject({
      status: "running",
      conversation_id: first.id,
    });
    expect(await backend.retrieveRun("local-run-2")).toMatchObject({
      status: "running",
      conversation_id: second.id,
    });
  } finally {
    if (firstConversationId) {
      await backend.cancelConversation(firstConversationId);
    }
    if (secondConversationId) {
      await backend.cancelConversation(secondConversationId);
    }
    directory.cleanup();
  }
});

test("abort parks a stale ready queue when no turn or approval is pending", async () => {
  const listener = createRuntime();
  setActiveRuntime(listener);
  try {
    const runtime = getOrCreateScopedRuntime(
      listener,
      "agent-stale-queue",
      "conversation-stale-queue",
    );
    const scope = {
      agentId: "agent-stale-queue",
      conversationId: "conversation-stale-queue",
    };
    runtime.queueRuntime.enqueue({
      kind: "task_notification",
      source: "task_notification",
      text: "<task-notification>done</task-notification>",
      ...scope,
    });
    runtime.queueRuntime.enqueue({
      kind: "message",
      source: "user",
      content: "queued",
      ...scope,
    });
    expect(runtime.turnLifecycle.kind).toBe("idle");
    const backendCancellations: string[] = [];

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: {
              agent_id: scope.agentId,
              conversation_id: scope.conversationId,
            },
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        {
          cancelConversation: async (_agentId, conversationId) => {
            backendCancellations.push(conversationId);
          },
        },
      ),
    ).toBe(true);
    expect(runtime.queueRuntime.readyLength).toBe(0);
    expect(runtime.queueRuntime.pausedCount).toBe(2);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(backendCancellations).toEqual([]);
  } finally {
    setActiveRuntime(null);
  }
});

test("transport loss preserves tool results without a user interruption reminder", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent", "conv");
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const result = {
    type: "tool" as const,
    tool_call_id: "call",
    status: "success" as const,
    tool_return: "done",
  };
  runtime.turnLifecycle.markTransportInterruption(lease);
  populateInterruptQueue(runtime, {
    agentId: "agent",
    conversationId: "conv",
    lastExecutionResults: [result],
    lastExecutingToolCallIds: [],
    lastNeedsUserInputToolCallIds: [],
  });
  runtime.turnLifecycle.finish(lease, "cancelled");
  expect(
    consumeTurnRecoveryInput(runtime, "agent", "conv").messagesToSend,
  ).toEqual([
    expect.objectContaining({ type: "approval", approvals: [result] }),
  ]);
});
