import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { addTask, getTask } from "@/cron/cron-file";
import {
  runCronTaskNow,
  startScheduler,
  stopScheduler,
} from "@/cron/scheduler";
import {
  markConversationDeletePending,
  releaseConversationDeletePending,
} from "@/websocket/listener/conversation-delete-pending";
import { createRuntime } from "@/websocket/listener/lifecycle";
import {
  getConversationRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";

const TEST_DIR = path.join(import.meta.dir, "__scheduler_delete_pending_tmp__");
const originalHome = process.env.LETTA_HOME;
const originalDesktopMode = process.env.LETTA_DESKTOP_MODE;
const originalSandboxId = process.env.LETTA_MANAGED_CLOUD_RUNTIME;

beforeEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.LETTA_HOME = TEST_DIR;
  process.env.LETTA_DESKTOP_MODE = "1";
  delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
});

afterEach(() => {
  stopScheduler();
  setActiveRuntime(null);
  rmSync(TEST_DIR, { recursive: true, force: true });
  if (originalHome) process.env.LETTA_HOME = originalHome;
  else delete process.env.LETTA_HOME;
  if (originalDesktopMode === undefined) delete process.env.LETTA_DESKTOP_MODE;
  else process.env.LETTA_DESKTOP_MODE = originalDesktopMode;
  if (originalSandboxId)
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = originalSandboxId;
});

test("a cron prompt is not queued onto a conversation that is being deleted", async () => {
  const task = addTask({
    agent_id: "agent-cron",
    conversation_id: "conv-deleting",
    name: "nightly",
    description: "fires into a conversation under deletion",
    cron: "0 0 * * *",
    recurring: true,
    prompt: "summarize",
  }).task;
  const listener = createRuntime();
  setActiveRuntime(listener);
  startScheduler(
    { kind: "local", bufferedAmount: 0, isOpen: () => true, send: () => {} },
    {
      connectionId: "conn-cron",
      wsUrl: "wss://example.test/ws",
      deviceId: "device-cron",
      connectionName: "cron",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    } as Parameters<typeof startScheduler>[1],
    async () => {},
  );

  const deletion = new Promise<void>(() => {});
  markConversationDeletePending(listener, "conv-deleting", deletion);
  const refused = await runCronTaskNow(task.id);

  expect(refused.success).toBe(false);
  expect(getTask(task.id)?.last_run_error).toBe(
    "Conversation is being deleted",
  );
  expect(
    getConversationRuntime(listener, "agent-cron", "conv-deleting"),
  ).toBeNull();

  releaseConversationDeletePending(listener, "conv-deleting", deletion);
  const fired = await runCronTaskNow(task.id);
  expect(fired.success).toBe(true);
});
