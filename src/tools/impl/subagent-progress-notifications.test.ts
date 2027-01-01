import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
  externalWorkerProgressListeners,
  openTaskProgressLog,
  recordRemoteTaskEvent,
  recordTaskEvent,
  recordTaskProgressRemoteText,
  stopTaskProgressNotifications,
} from "./task-transcript";

const id = "progress-worker";
let dir: string;
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  closeTaskProgressLog(id);
  clearSubagentsByIds([id]);
});

function start() {
  let time = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  const next = () => [...timers].sort((a, b) => a.at - b.at)[0];
  const messages: string[] = [];
  const controller = new AbortController();
  registerSubagent(id, "Agent", "check");
  const lifecycle = new SubagentLifecycle({
    taskId: "task_1",
    description: "check",
    outputFile: "task.log",
    deliver: (text) => messages.push(text),
  });
  const progress = startProgressNotifications(
    { subagentId: id, startTime: new Date(0) },
    lifecycle,
    controller.signal,
    {
      now: () => time,
      schedule(run, delay) {
        const timer = { at: time + delay, run };
        timers.add(timer);
        return () => timers.delete(timer);
      },
    },
  );
  dir = mkdtempSync(join(tmpdir(), "progress-"));
  openTaskProgressLog(id, join(dir, "task.log"), undefined, {
    progress,
    now: () => new Date(time),
    redactions: { TEST_KEY: "private-value" },
  });
  return {
    messages,
    controller,
    lifecycle,
    pending: () => next()?.at,
    advance(to: number) {
      let timer = next();
      while (timer && timer.at <= to) {
        time = timer.at;
        timers.delete(timer);
        timer.run();
        timer = next();
      }
      time = to;
    },
  };
}

test("delivers whole messages before the next heartbeat and reserves final answers for completion", () => {
  const { advance, lifecycle, messages } = start();
  const { onText } = externalWorkerProgressListeners(id);
  const prefix = "a".repeat(500);
  onText(`${prefix}\nfirst & <one> private-value`, "commentary");
  onText(`${prefix}\nsecond`, "partial_answer");
  expect(messages).toHaveLength(2);
  expect(messages[0]).toContain(
    `${prefix}\nfirst &amp; &lt;one&gt; TEST_KEY=&lt;REDACTED&gt;`,
  );
  expect(messages[1]).toContain(`${prefix}\nsecond`);
  expect(getSubagentById(id)?.progressTexts?.at(-1)?.text).toBe(
    `${"a".repeat(300)}…`,
  );
  onText("Config loaded", "notice");
  onText("final", "final_answer");
  advance(300);
  expect(messages).toHaveLength(2);
  lifecycle.settle({ success: true, report: "final" });
  lifecycle.deliverTerminal();
  expect(messages[2]).toContain("<seq>3</seq>\n<status>completed</status>");
});

test("keeps heartbeat deadlines and shared sequence numbers on tool-only stretches", () => {
  const { advance, lifecycle, messages } = start();
  addToolCall(id, "call", "Read", "{}");
  for (const [index, deadline] of [
    90_000, 270_000, 570_000, 870_000,
  ].entries()) {
    advance(deadline - 1);
    expect(messages).toHaveLength(index);
    advance(deadline);
    expect(messages).toHaveLength(index + 1);
    const xml = messages[index] ?? "";
    expect(xml).toContain(`<seq>${index + 1}</seq>\n<status>running</status>`);
    expect(xml).toContain(`<result>Latest tool: Read</result>`);
    expect(xml).toContain(
      `<usage>tool_uses: 1\nduration_ms: ${deadline}\nresult_chars: ${"Latest tool: Read".length}</usage>`,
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
  const update = "Preview ready.";
  recordTaskEvent(id, { type: "text", text: update, phase: "commentary" });
  expect(messages).toHaveLength(2);
  expect(pending()).toBe(270_000);
  advance(270_000);
  expect(messages[1]).toContain(
    `<assistant-message terminal="false">${update}</assistant-message>`,
  );
  expect(messages[1]).toContain(`message_chars: ${update.length}</usage>`);
  expect(messages[1]).not.toContain("last event");
  advance(570_000);
  expect(messages[2]).not.toContain(update);
  expect(messages[3]).toContain("last event 450s ago");
});

test("unphased remote chunks update previews and activity without waking the parent", () => {
  const { advance, messages, pending } = start();
  advance(60_000);
  for (let seq = 1; seq <= 100; seq++) {
    recordRemoteTaskEvent(id, {
      seq,
      at: new Date(60_000).toISOString(),
      type: "text",
      text: String(seq).padStart(40, "x"),
    });
  }
  expect(getSubagentById(id)?.progressTextCount).toBe(100);
  advance(89_999);
  expect(messages).toHaveLength(0);
  advance(90_000);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("last event 30s ago");
  expect(messages[0]).not.toContain("<assistant-message");
  expect(pending()).toBe(270_000);
  stopTaskProgressNotifications(id);
  expect(pending()).toBeUndefined();
});

test("an unphased message stays out of progress even when a tool follows", () => {
  const { advance, lifecycle, messages } = start();
  const { onText, onToolCall } = externalWorkerProgressListeners(id);
  onText("checking");
  onToolCall({ id: "read", name: "Read", args: "{}" });
  onText("done");
  advance(2_000);
  lifecycle.handle({ type: "turn_ended", text: "done" });
  lifecycle.deliverTerminal();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("<status>completed</status>");
});

test("only active turns deliver commentary", () => {
  const { advance, lifecycle, messages, pending } = start();
  lifecycle.handle({
    type: "background_changed",
    jobs: [{ id: "1", label: "build" }],
  });
  lifecycle.handle({ type: "turn_ended", text: "report" });
  recordTaskEvent(id, {
    type: "text",
    phase: "commentary",
    text: "while waiting",
  });
  lifecycle.handle({ type: "woke" });
  expect(pending()).toBe(90_000);
  advance(300);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("<status>waiting</status>");
  recordTaskEvent(id, { type: "text", text: "new turn", phase: "commentary" });
  expect(messages[1]).toContain("new turn");
});

test.each(["completed", "failed", "stopped", "aborted"])(
  "%s before the first deadline cancels pending and future progress",
  (end) => {
    const { advance, controller, lifecycle, messages, pending } = start();
    advance(89_999);
    recordTaskEvent(id, { type: "text", text: "early" });
    if (end === "aborted") controller.abort();
    else
      lifecycle.settle({
        success: end === "completed",
        stopped: end === "stopped",
        report: "",
      });
    expect(pending()).toBeUndefined();
    advance(200_000);
    recordTaskEvent(id, { type: "text", phase: "commentary", text: "late" });
    expect(messages).toHaveLength(0);
  },
);

test("remote replay delivers full events once and keeps snapshot previews out of messages", () => {
  const { advance, messages } = start();
  const at = new Date(0).toISOString();
  const event = {
    seq: 1,
    at,
    type: "text" as const,
    phase: "commentary",
    text: "stream",
  };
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
  expect(messages[1]).toContain("last event 45s ago");
  expect(messages[0]).toContain("stream");
  expect(messages.join("")).not.toContain("snapshot");
  expect(messages.join("")).not.toContain("private");
  expect(getSubagentById(id)?.progressTextCount).toBe(2);
  closeTaskProgressLog(id);
  advance(400_000);
  recordTaskEvent(id, { type: "text", phase: "commentary", text: "late" });
  expect(messages).toHaveLength(2);
});
