import { afterEach, describe, expect, mock, test } from "bun:test";
import type { Backend } from "@/backend";
import { ConversationBusyError } from "@/backend/conversation-busy-error";
import { subscribeListenerConnection } from "./connection";
import { deleteConversationFromListener } from "./conversation-delete";
import { isConversationDeletePending } from "./conversation-delete-pending";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type {
  ConversationRuntime,
  ListenerConnectionState,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

afterEach(() => {
  setActiveRuntime(null);
});

function recordingBackend(
  failures: Error[] = [],
): Backend & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    async deleteConversation(conversationId: string) {
      const failure = failures.shift();
      if (failure) throw failure;
      deleted.push(conversationId);
      return undefined as never;
    },
  } as unknown as Backend & { deleted: string[] };
}

function blockingBackend(): Backend & {
  started: Promise<void>;
  finish: (error?: Error) => void;
} {
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let finish: (error?: Error) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    finish = (error) => (error ? reject(error) : resolve());
  });
  return {
    started,
    finish: (error?: Error) => finish(error),
    async deleteConversation() {
      markStarted();
      await done;
      return undefined as never;
    },
  } as unknown as Backend & {
    started: Promise<void>;
    finish: (error?: Error) => void;
  };
}

function addSubscribedConnection(
  listener: ListenerRuntime,
  connectionId: string,
  conversationId: string,
): void {
  listener.connections.set(connectionId, {
    id: connectionId,
    subscriptions: new Set<string>(),
  } as unknown as ListenerConnectionState);
  subscribeListenerConnection(listener, connectionId, {
    agent_id: "agent-1",
    conversation_id: conversationId,
  });
}

function waitOnApproval(runtime: ConversationRuntime): () => void {
  runtime.pendingApprovalResolvers.set("approval-1", {
    requestId: "approval-1",
    connectionIds: new Set(),
    resolve: () => {},
    reject: () => {},
  });
  return () => runtime.pendingApprovalResolvers.delete("approval-1");
}

describe("deleteConversationFromListener", () => {
  test("refuses while the listener is waiting on an approval for the conversation", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    waitOnApproval(runtime);
    const backend = recordingBackend();

    await expect(
      deleteConversationFromListener(backend, "conv-1", { listener }),
    ).rejects.toBeInstanceOf(ConversationBusyError);

    expect(backend.deleted).toEqual([]);
    expect(listener.conversationRuntimes.get(runtime.key)).toBe(runtime);
  });

  test("deletes and removes the runtime once the conversation is idle", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const other = getOrCreateScopedRuntime(listener, "agent-1", "conv-2");
    const settle = waitOnApproval(runtime);
    const backend = recordingBackend();

    const deletion = deleteConversationFromListener(backend, "conv-1", {
      listener,
      waitForIdleMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(backend.deleted).toEqual([]);
    settle();
    await deletion;

    expect(backend.deleted).toEqual(["conv-1"]);
    expect(listener.conversationRuntimes.has(runtime.key)).toBe(false);
    expect(listener.conversationRuntimes.get(other.key)).toBe(other);
  });

  test("retries backend busy errors until the deadline but not other errors", async () => {
    const listener = createRuntime();
    const busyThenOk = recordingBackend([
      new ConversationBusyError("still saving"),
      new ConversationBusyError("still saving"),
    ]);
    await deleteConversationFromListener(busyThenOk, "conv-1", {
      listener,
      waitForIdleMs: 5_000,
    });
    expect(busyThenOk.deleted).toEqual(["conv-1"]);

    const alwaysBusy = recordingBackend(
      Array.from({ length: 100 }, () => new ConversationBusyError("busy")),
    );
    await expect(
      deleteConversationFromListener(alwaysBusy, "conv-1", {
        listener,
        waitForIdleMs: 250,
      }),
    ).rejects.toBeInstanceOf(ConversationBusyError);
    expect(alwaysBusy.deleted).toEqual([]);

    const notFound = recordingBackend([new Error("not found")]);
    await expect(
      deleteConversationFromListener(notFound, "conv-1", {
        listener,
        waitForIdleMs: 5_000,
      }),
    ).rejects.toThrow("not found");
    expect(notFound.deleted).toEqual([]);
  });

  test("rejects new input while the backend delete is in flight", async () => {
    const listener = createRuntime();
    setActiveRuntime(listener);
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const backend = blockingBackend();
    const deletion = deleteConversationFromListener(backend, "conv-1", {
      listener,
    });
    await backend.started;

    const acknowledgements: unknown[] = [];
    const processQueuedTurn = mock(async () => {});
    const processIncomingMessage = mock(async () => {});
    dispatchInboundMessageWhenReady({
      listener,
      runtime,
      incoming: {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        messages: [
          {
            role: "user",
            content: "hi",
            client_message_id: "cm-during-delete",
          },
        ],
      },
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send: () => {},
      },
      options: { connectionId: "conn-1" } as StartListenerOptions,
      processQueuedTurn,
      processIncomingMessage,
      trackListenerError: () => {},
      onInputAccepted: (ack) => acknowledgements.push(ack),
    });
    await runtime.messageQueue;

    expect(acknowledgements).toEqual([{ accepted: false }]);
    expect(runtime.queueRuntime.length).toBe(0);
    expect(processQueuedTurn).not.toHaveBeenCalled();
    expect(processIncomingMessage).not.toHaveBeenCalled();

    backend.finish();
    await deletion;
    expect(listener.conversationRuntimes.has(runtime.key)).toBe(false);
  });

  test("refuses a second delete while one is in flight and releases the guard on failure", async () => {
    const listener = createRuntime();
    const backend = blockingBackend();
    const deletion = deleteConversationFromListener(backend, "conv-1", {
      listener,
    });
    await backend.started;
    expect(isConversationDeletePending(listener, "conv-1")).toBe(true);

    await expect(
      deleteConversationFromListener(recordingBackend(), "conv-1", {
        listener,
      }),
    ).rejects.toBeInstanceOf(ConversationBusyError);

    backend.finish(new Error("network down"));
    await expect(deletion).rejects.toThrow("network down");
    expect(isConversationDeletePending(listener, "conv-1")).toBe(false);

    const retry = recordingBackend();
    await deleteConversationFromListener(retry, "conv-1", { listener });
    expect(retry.deleted).toEqual(["conv-1"]);
  });

  test("drops subscriptions to the deleted conversation only", async () => {
    const listener = createRuntime();
    getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    addSubscribedConnection(listener, "conn-deleted", "conv-1");
    addSubscribedConnection(listener, "conn-other", "conv-2");
    const deletedKey = [...listener.connectionIdsByRuntimeKey.keys()].find(
      (key) => key.endsWith("::conversation:conv-1"),
    );
    if (!deletedKey) throw new Error("expected a subscription to conv-1");

    await deleteConversationFromListener(recordingBackend(), "conv-1", {
      listener,
    });

    expect(listener.connectionIdsByRuntimeKey.has(deletedKey)).toBe(false);
    expect(
      listener.connections.get("conn-deleted")?.subscriptions.has(deletedKey),
    ).toBe(false);
    expect([...listener.connectionIdsByRuntimeKey.values()]).toEqual([
      new Set(["conn-other"]),
    ]);
  });
});
