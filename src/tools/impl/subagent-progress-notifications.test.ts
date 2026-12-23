import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addProgressText,
  addToolCall,
  clearSubagentsByIds,
  getSubagentById,
  registerSubagent,
} from "@/agent/subagent-state";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { extractTaskNotificationsForDisplay } from "@/utils/task-notifications";
import { startProgressNotifications } from "./subagent-progress-notifications";
import {
  closeTaskProgressLog,
  openTaskProgressLog,
  recordRemoteTaskEvent,
  recordTaskProgressRemoteText,
} from "./task-transcript";

const id = "progress-worker";
afterEach(() => {
  closeTaskProgressLog(id);
  clearSubagentsByIds([id]);
});

function start() {
  let time = 0;
  let timer: { at: number; run: () => void } | undefined;
  const messages: string[] = [];
  const controller = new AbortController();
  registerSubagent(id, "Agent", "check");
  const lifecycle = new SubagentLifecycle({
    taskId: "task_1",
    description: "check",
    outputFile: "task.log",
    deliver: (text) => messages.push(text),
  });
  const stopProgress = startProgressNotifications(
    { subagentId: id, startTime: new Date(0) },
    lifecycle,
    controller.signal,
    {
      now: () => time,
      schedule(run, delay) {
        expect(timer).toBeUndefined();
        timer = { at: time + delay, run };
        return () => {
          timer = undefined;
        };
      },
    },
  );
  return {
    messages,
    controller,
    lifecycle,
    stopProgress,
    pending: () => timer?.at,
    advance(to: number) {
      while (timer && timer.at <= to) {
        time = timer.at;
        const { run } = timer;
        timer = undefined;
        run();
      }
      time = to;
    },
  };
}

test("flushes only new excerpts at 90s, then 3m, then every 5m with shared sequence numbers", () => {
  const { advance, lifecycle, messages } = start();
  addProgressText(id, "first");
  addToolCall(id, "call", "Read", "{}");
  addProgressText(id, "second");
  for (const [index, deadline] of [
    90_000, 270_000, 570_000, 870_000,
  ].entries()) {
    if (index) addProgressText(id, String(index));
    advance(deadline - 1);
    expect(messages).toHaveLength(index);
    advance(deadline);
    expect(messages).toHaveLength(index + 1);
    const xml = messages[index] ?? "";
    expect(xml).toContain(`<seq>${index + 1}</seq>\n<status>running</status>`);
    expect(xml).toContain(`<result>${index || "first\nsecond"}</result>`);
    expect(xml).toContain(
      `<usage>tool_uses: 1\nduration_ms: ${deadline}\nresult_chars: ${String(index || "first\nsecond").length}</usage>`,
    );
    expect(xml).toContain("<transcript>task.log</transcript>");
    expect(extractTaskNotificationsForDisplay(xml).cleanedText).toBe("");
  }
  lifecycle.settle({ success: true, report: "done" });
  lifecycle.deliverTerminal();
  expect(messages[4]).toContain("<seq>5</seq>\n<status>completed</status>");
});

test("tool calls do not postpone progress, even when the last call stalls", () => {
  const { advance, messages, pending, controller } = start();
  addToolCall(id, "one", "Read", "{}");
  advance(89_999);
  addToolCall(id, "two", "Bash", "{}");
  expect(messages).toHaveLength(0);
  advance(90_000);
  expect(messages[0]).toContain("<status>running</status>");
  expect(messages[0]).toContain("tool_uses: 2");
  expect(messages[0]).toContain("Bash");
  advance(270_000);
  expect(messages[1]).toContain("last event 180s ago");
  expect(pending()).toBe(570_000);
  controller.abort();
  expect(pending()).toBeUndefined();
});

test("a silent worker reports elapsed time and flushes later text only once", () => {
  const { advance, messages, pending } = start();
  advance(90_000);
  expect(messages[0]).toContain("<status>running</status>");
  expect(messages[0]).toContain("duration_ms: 90000");
  advance(120_000);
  addProgressText(id, "first");
  expect(messages).toHaveLength(1);
  expect(pending()).toBe(270_000);
  advance(270_000);
  expect(messages[1]).toContain("<result>first</result>");
  advance(570_000);
  expect(messages[2]).not.toContain("first");
  expect(messages[2]).toContain("last event 450s ago");
});

test.each(["completed", "failed", "stopped", "aborted"])(
  "%s before the first deadline cancels pending and future progress",
  (end) => {
    const { advance, controller, lifecycle, messages, pending } = start();
    addProgressText(id, "early");
    advance(89_999);
    if (end === "aborted") controller.abort();
    else
      lifecycle.settle({
        success: end === "completed",
        stopped: end === "stopped",
        report: "",
      });
    expect(pending()).toBeUndefined();
    advance(200_000);
    addProgressText(id, "late");
    expect(messages).toHaveLength(0);
  },
);

test("remote events and snapshot fallback feed the same buffer once per entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "progress-"));
  const { advance, messages, stopProgress } = start();
  try {
    openTaskProgressLog(id, join(dir, "task.log"), undefined, {
      stopProgress,
      redactions: {},
    });
    const at = new Date(0).toISOString();
    const event = { seq: 1, at, type: "text" as const, text: "stream" };
    recordRemoteTaskEvent(id, event);
    recordTaskProgressRemoteText(id, { id: "text-2", at, text: "snapshot" });
    recordRemoteTaskEvent(id, event);
    recordRemoteTaskEvent(id, {
      ...event,
      seq: 2,
      at: new Date(45_000).toISOString(),
      type: "reasoning",
      text: "private",
    });
    advance(90_000);
    expect(messages[0]).toContain("last event 45s ago");
    expect(messages[0]).toContain("<result>stream\nsnapshot</result>");
    expect(getSubagentById(id)?.progressTextCount).toBe(2);
    closeTaskProgressLog(id);
    advance(400_000);
    addProgressText(id, "late");
    expect(messages).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
