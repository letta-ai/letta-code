import { afterEach, beforeAll, expect, jest, test } from "bun:test";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { settingsManager } from "@/settings-manager";
import {
  __resetCodexSessionsForTests,
  sendCodexMessage,
  startCodexTurn,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";

beforeAll(() => settingsManager.initialize());
afterEach(() => __resetCodexSessionsForTests());

test("a startup failure never publishes a running row", async () => {
  const fake = new FakeCodexTransport();
  const statuses: string[] = [];
  fake.initializeError = true;
  const openStatusWriter = (initial: string) => {
    statuses.push(initial);
    return (status: string) => {
      statuses.push(status);
    };
  };
  await expect(
    sendCodexMessage(
      {
        threadId: "thread-1",
        prompt: "Continue",
        parentAgentId: "parent",
        cwd: "/",
        openStatusWriter,
      },
      { createTransport: () => fake.transport() },
    ),
  ).rejects.toThrow("initialize failed");
  expect(statuses).toEqual(["starting", "failed"]);
});

test("a follow-up wakes the same task and stale completions cannot replace its report", async () => {
  const fake = new FakeCodexTransport();
  const statuses: string[] = [];
  const notifications: string[] = [];
  const onActive = jest.fn();
  const lifecycle = new SubagentLifecycle({
    taskId: "task-1",
    description: "Research",
    onActive,
    openStatusWriter: (initial) => {
      statuses.push(initial);
      return (status) => {
        statuses.push(status);
      };
    },
    deliver: (notification) => notifications.push(notification),
  });
  const options = { prompt: "Work", parentAgentId: "parent", cwd: "/" };
  const handle = await startCodexTurn(
    { ...options, lifecycle },
    {
      createTransport: () => fake.transport(),
    },
  );
  expect(statuses).toEqual(["starting"]);
  fake.item("item/completed", {
    type: "collabAgentToolCall",
    agentsStates: { child: { status: "running" } },
  });
  expect(statuses).toEqual(["starting", "running"]);
  expect(onActive).toHaveBeenCalledTimes(1);
  expect(notifications).toHaveLength(0);
  fake.complete("First report");
  await Bun.sleep(0);
  expect(statuses).toEqual(["starting", "running", "idle"]);
  const receipt = await sendCodexMessage({
    ...options,
    threadId: handle.threadId,
    beforeStart: async () => {
      throw new Error("A continuation must reuse the original capture");
    },
  });
  expect(receipt.mode).toBe("continued");
  expect(receipt.completion).toBe(handle.completion);
  fake.complete("Stale result", true, handle.turnId);
  fake.item("item/completed", {
    type: "collabAgentToolCall",
    agentsStates: { child: { status: "completed" } },
  });
  fake.complete("Final report");
  fake.complete("Duplicate");
  expect(await handle.completion).toMatchObject({
    success: true,
    report: "First report\n\nFinal report",
  });
  expect(statuses).toEqual([
    "starting",
    "running",
    "idle",
    "running",
    "completed",
  ]);
  lifecycle.deliverTerminal();
  lifecycle.deliverTerminal();
  expect(notifications).toHaveLength(2);
  expect(notifications[0]).toContain("<status>waiting</status>");
  expect(notifications[1]).toContain("<status>completed</status>");
  expect(notifications.at(-1)).toContain("First report\n\nFinal report");
});
