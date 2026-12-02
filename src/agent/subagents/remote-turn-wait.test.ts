import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import { clearSubagentsByIds, registerSubagent } from "@/agent/subagent-state";
import type {
  EnqueueReceipt,
  ExactSuperRun,
} from "@/backend/api/conversation-enqueue";
import {
  closeTaskProgressLog,
  openTaskProgressLog,
} from "@/tools/impl/task-transcript";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  collectRemoteTurnResult,
  reportAcrossWakeups,
} from "./remote-turn-wait";
import type { ExecutionState } from "./subagent-stream";
import {
  forgetSubagentTurnNotifications,
  registerSubagentTurnNotifications,
} from "./turn-notifications";

beforeEach(clearPendingMessages);
afterEach(clearPendingMessages);

const SUBAGENT = "subagent-remote-1";

function superRun(runIds: string[], done = false): ExactSuperRun {
  return {
    id: "sr-1",
    status: done ? "COM" : "STR",
    completed_at: done ? "2026-11-01T10:00:09.000Z" : null,
    cancelled_at: null,
    errored_at: null,
    error: null,
    run_ids: runIds,
  };
}

const say = (id: string, second: number, content: string) =>
  ({
    id,
    date: `2026-11-01T10:00:0${second}.000Z`,
    message_type: "assistant_message",
    content,
    seq_id: second,
  }) as Message;

test("streams a remote Letta subagent's progress into the output file while it runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-turn-progress-"));
  const outputFile = join(dir, "task.log");
  writeFileSync(outputFile, "");
  openTaskProgressLog(SUBAGENT, outputFile);
  const run1 = [
    say("m1", 1, "Listing the checkout first."),
    {
      id: "m1",
      date: "2026-11-01T10:00:01.000Z",
      message_type: "approval_request_message",
      tool_call: { tool_call_id: "c1", name: "Bash", arguments: '{"cmd":1}' },
    } as Message,
  ];
  const run2 = [
    {
      id: "m1r",
      date: "2026-11-01T10:00:02.000Z",
      message_type: "tool_return_message",
      tool_call_id: "c1",
      status: "success",
      tool_return: "a.txt",
    } as Message,
    say("m2", 3, "Build is running."),
    {
      id: "m2n",
      date: "2026-11-01T10:00:04.000Z",
      message_type: "user_message",
      content:
        "<task-notification><summary>Build failed</summary>error: x</task-notification>",
    } as Message,
  ];
  const polls = [
    superRun(["run-1"]),
    superRun(["run-2", "run-1"]),
    superRun(["run-2", "run-1"]),
    superRun(["run-2", "run-1"], true),
  ];
  let poll = 0;
  let reads = 0;
  let run2Reads = 0;
  const midRun: string[] = [];
  try {
    const result = await collectRemoteTurnResult(
      {
        status: "queued",
        agent_id: "agent-1",
        conversation_id: "conv-1",
        super_run_id: "sr-1",
      } as EnqueueReceipt,
      { displayedToolCalls: new Set() } as ExecutionState,
      SUBAGENT,
      new AbortController().signal,
      {
        exact: async () => {
          midRun.push(readFileSync(outputFile, "utf8"));
          return polls[Math.min(poll++, polls.length - 1)] as ExactSuperRun;
        },
        run: async (id) => ({ id, status: "completed" }) as Run,
        listMessages: async (runId) => {
          if (reads++ === 0) throw new Error("socket hang up");
          if (runId === "run-1") return run1;
          if (++run2Reads < 3) return run2;
          return [...run2, say("m3", 8, "Build passed.")];
        },
        pollMs: 0,
        progressMs: 0,
        sleep: async () => {},
      },
    );

    expect(result).toMatchObject({
      success: true,
      report: "Build is running.\n\nBuild passed.",
    });
    expect(midRun[3]).toBe(
      "[2026-11-01T10:00:01.000Z] text: Listing the checkout first.\n" +
        '[2026-11-01T10:00:01.000Z] tool: Bash {"cmd":1}\n' +
        "[2026-11-01T10:00:02.000Z] result: Bash ok, 5 B\n" +
        "[2026-11-01T10:00:03.000Z] text: Build is running.\n" +
        "[2026-11-01T10:00:04.000Z] notification: Build failed\n",
    );
    expect(readFileSync(outputFile, "utf8")).toBe(
      `${midRun[3]}[2026-11-01T10:00:08.000Z] text: Build passed.\n`,
    );
  } finally {
    closeTaskProgressLog(SUBAGENT);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { active_bash_count: 4 },
  { active_non_persistent_monitor_count: 4 },
  { active_bash_count: 1, active_non_persistent_monitor_count: 3 },
])(
  "notifies once while a completed child waits on %j, then returns the terminal result",
  async (counts) => {
    const queued: QueuedMessage[] = [];
    clearPendingMessages();
    setMessageQueueAdder((message) => queued.push(message));
    registerSubagent(SUBAGENT, "general-purpose", "test", undefined, true);
    registerSubagentTurnNotifications(SUBAGENT, {
      taskId: "task_1",
      description: "test",
    });
    let poll = 0;
    let settled = false;
    try {
      const pending = collectRemoteTurnResult(
        {
          status: "queued",
          agent_id: "agent-1",
          conversation_id: "conv-1",
          super_run_id: "sr-1",
        } as EnqueueReceipt,
        { displayedToolCalls: new Set() } as ExecutionState,
        SUBAGENT,
        new AbortController().signal,
        {
          exact: async () => {
            poll += 1;
            if (poll <= 3) return { ...superRun(["run-1"]), status: "STC" };
            return superRun(["run-2", "run-1"], true);
          },
          run: async (id) =>
            ({ id, status: "completed", stop_reason: "end_turn" }) as Run,
          listMessages: async (id) => [
            say(id, 1, id === "run-1" ? "Build is running." : "Build passed."),
          ],
          runtimeStatus: async () => ({
            conversation_id: "conv-1",
            state: "ACTIVE",
            loop_state: { status: "WAITING_ON_INPUT" },
            active_run_ids: [],
            ...counts,
            last_activity_at: 0,
          }),
          sleep: async () => {
            expect(settled).toBe(false);
            expect(queued).toHaveLength(1);
            expect(queued[0]).toMatchObject({ kind: "task_notification" });
            expect(queued[0]?.text).toContain("<task-id>task_1</task-id>");
            expect(queued[0]?.text).toContain("<status>waiting</status>");
            expect(queued[0]?.text).toContain("Build is running.");
            expect(queued[0]?.text).toContain("Waiting on:\n- ");
          },
          progressMs: 0,
        },
      ).then((result) => {
        settled = true;
        return result;
      });
      expect(await pending).toMatchObject({
        success: true,
        report: "Build passed.",
      });
      expect(poll).toBe(4);
      expect(queued).toHaveLength(1);
    } finally {
      setMessageQueueAdder(null);
      forgetSubagentTurnNotifications(SUBAGENT);
      clearSubagentsByIds([SUBAGENT]);
    }
  },
);

test("does not notify a foreground Task's parent, which is blocked in this wait", async () => {
  const queued: QueuedMessage[] = [];
  clearPendingMessages();
  setMessageQueueAdder((message) => queued.push(message));
  registerSubagent(SUBAGENT, "general-purpose", "test", undefined, false);
  let poll = 0;
  try {
    const result = await collectRemoteTurnResult(
      {
        status: "queued",
        agent_id: "agent-1",
        conversation_id: "conv-1",
        super_run_id: "sr-1",
      } as EnqueueReceipt,
      { displayedToolCalls: new Set() } as ExecutionState,
      SUBAGENT,
      new AbortController().signal,
      {
        exact: async () => {
          poll += 1;
          if (poll <= 3) return { ...superRun(["run-1"]), status: "STC" };
          return superRun(["run-2", "run-1"], true);
        },
        run: async (id) =>
          ({ id, status: "completed", stop_reason: "end_turn" }) as Run,
        listMessages: async (id) => [
          say(id, 1, id === "run-1" ? "Build is running." : "Build passed."),
        ],
        runtimeStatus: async () => ({
          conversation_id: "conv-1",
          state: "ACTIVE",
          loop_state: { status: "WAITING_ON_INPUT" },
          active_run_ids: [],
          active_bash_count: 4,
          last_activity_at: 0,
        }),
        sleep: async () => {},
        progressMs: 0,
      },
    );
    expect(result).toMatchObject({ success: true, report: "Build passed." });
    expect(queued).toHaveLength(0);
  } finally {
    setMessageQueueAdder(null);
    clearSubagentsByIds([SUBAGENT]);
  }
});

test("keeps each turn's last reply when background completions wake the child", () => {
  const wake = (id: string, second: number) =>
    ({
      id,
      date: `2026-11-01T10:00:0${second}.000Z`,
      message_type: "user_message",
      content: [
        { type: "text", text: "<task-notification>done</task-notification>" },
      ],
    }) as Message;
  const report = say("m2", 2, "Full report.");
  const runs = new Map<string, Message[]>([
    ["run-1", [say("m1", 1, "Checking."), report]],
    ["run-2", [report, wake("u1", 3)]],
    ["run-3", [wake("u2", 4)]],
    ["run-4", [wake("u2", 4), say("m5", 5, "Nothing changes.")]],
  ]);
  expect(
    reportAcrossWakeups(
      "Nothing changes.",
      ["run-4", "run-3", "run-2", "run-1"],
      runs,
    ),
  ).toBe("Full report.\n\nNothing changes.");
  expect(reportAcrossWakeups("Full report.", ["run-2", "run-1"], runs)).toBe(
    "Full report.",
  );
});
