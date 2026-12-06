import { afterEach, expect, test } from "bun:test";
import type WebSocket from "ws";
import { MANAGED_CLOUD_RUNTIME_ENV } from "@/managed-cloud-runtime";
import { resetDiskSpaceAlertForTests } from "@/reminders/disk-space";
import { addToMessageQueue } from "@/utils/message-queue-bridge";
import { handleTaskControlCommand } from "./commands/task-control";
import { openListenerConnection } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import {
  clearProcessServices,
  deliverSandboxDiskAlert,
  installProcessEventRouting,
} from "./process-services";
import {
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getConversationRuntime,
  setActiveRuntime,
} from "./runtime";
import { LocalListenerTransport } from "./transport";

const originalManaged = process.env[MANAGED_CLOUD_RUNTIME_ENV];

afterEach(() => {
  if (originalManaged === undefined)
    delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
  else process.env[MANAGED_CLOUD_RUNTIME_ENV] = originalManaged;
  resetDiskSpaceAlertForTests();
});

function startProcessServices() {
  const listener = createRuntime();
  installProcessEventRouting({
    runtime: listener,
    processTransport: new LocalListenerTransport(),
    opts: {
      connectionId: "conn-disk",
      wsUrl: "ws://test",
      deviceId: "device-disk",
      connectionName: "test",
      onConnected() {},
      onDisconnected() {},
      onError() {},
    },
    processQueuedTurn: async () => {},
  });
  return listener;
}

test("a remote caller's sideband launch scope cannot receive local turn notifications", async () => {
  const listener = startProcessServices();
  const previousRuntime = getActiveRuntime();
  setActiveRuntime(listener);
  const socket = new LocalListenerTransport() as unknown as WebSocket;
  const opts = {
    connectionId: "conn-worker",
    wsUrl: "ws://test",
    deviceId: "device-worker",
    connectionName: "worker",
    onConnected() {},
    onDisconnected() {},
    onError() {},
  };
  const cancellation = new AbortController();
  cancellation.abort();
  openListenerConnection({
    runtime: listener,
    connectionId: opts.connectionId,
    writer: socket,
    cancellation,
    options: opts,
  });
  const agentId = "agent-caller";
  const conversationId = "conv-caller";
  try {
    const tasks: Promise<void>[] = [];
    await handleTaskControlCommand(
      {
        type: "launch_subagent",
        request_id: "launch-worker",
        runtime: { agent_id: agentId, conversation_id: conversationId },
        args: {
          subagent_type: "claude-code",
          description: "Status check",
          prompt: "Check status",
        },
        notify: "caller",
      },
      {
        runtime: listener,
        socket,
        connectionId: opts.connectionId,
        getOrCreateScopedRuntime,
        runDetachedListenerTask: (_name, task) => tasks.push(task()),
        safeSocketSend: () => true,
      },
    );
    await Promise.all(tasks);
    const parent = getConversationRuntime(listener, agentId, conversationId);
    if (!parent) throw new Error("The launch did not create its parent scope");

    deliverSandboxDiskAlert(listener, "LOW DISK SPACE");
    expect(parent.queueRuntime.length).toBe(0);
    expect(parent.queuePumpScheduled).toBe(false);

    addToMessageQueue({
      kind: "task_notification",
      text: "A background task finished",
      agentId,
      conversationId,
    });
    expect(parent.queueRuntime.length).toBe(0);
    expect(parent.queuePumpScheduled).toBe(false);

    const local = getOrCreateScopedRuntime(
      listener,
      "agent-local",
      "conv-local",
    );
    deliverSandboxDiskAlert(listener, "LOW DISK SPACE");
    expect(local.queueRuntime.length).toBe(1);
    expect(local.queuePumpScheduled).toBe(true);
    expect(parent.queueRuntime.length).toBe(0);
    await local.messageQueue;

    expect(evictConversationRuntimeIfIdle(parent)).toBe(true);
    const notification = {
      kind: "task_notification",
      text: "A background task finished",
      agentId,
      conversationId,
    } as const;
    addToMessageQueue(notification);
    expect(
      getConversationRuntime(listener, agentId, conversationId),
    ).toBeNull();

    const resumed = getOrCreateScopedRuntime(listener, agentId, conversationId);
    expect(
      enqueueInboundUserMessage(resumed, {
        type: "message",
        agentId,
        conversationId,
        messages: [{ role: "user", content: "Continue here" }],
      }),
    ).toBe(true);
    addToMessageQueue(notification);
    expect(resumed.queueRuntime.length).toBe(2);
    await resumed.messageQueue;
  } finally {
    clearProcessServices(listener);
    setActiveRuntime(previousRuntime);
  }
});
