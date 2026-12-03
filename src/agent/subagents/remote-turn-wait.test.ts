import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import {
  clearSubagentsByIds,
  getSubagents,
  registerSubagent,
} from "@/agent/subagent-state";
import type {
  EnqueueReceipt,
  ExactSuperRun,
} from "@/backend/api/conversation-enqueue";
import * as enqueueApi from "@/backend/api/conversation-enqueue";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { registerLocalSubagentStop } from "@/tools/impl/subagent-stop-bridge";
import { task_stop } from "@/tools/impl/task-stop";
import {
  closeTaskProgressLog,
  openTaskProgressLog,
} from "@/tools/impl/task-transcript";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { stopListenerConversation } from "@/websocket/listener/commands/stop-conversation";
import { trackChildSend } from "./child-send-tracking";
import { SubagentLifecycle, type SubagentRowStatus } from "./lifecycle";
import { collectRemoteTurnResult } from "./remote-turn-wait";
import type { ExecutionState } from "./subagent-stream";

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

    expect(result).toMatchObject({ success: true, report: "Build passed." });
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
    const statuses: SubagentRowStatus[] = [];
    const lifecycle = new SubagentLifecycle({
      taskId: SUBAGENT,
      description: "test",
      openStatusWriter: (initial) => {
        statuses.push(initial);
        return (status) => statuses.push(status);
      },
      deliver: (text) => queued.push({ kind: "task_notification", text }),
    });
    backgroundTasks.set(SUBAGENT, {
      subagentId: SUBAGENT,
      description: "test",
      subagentType: "general-purpose",
      status: "running",
      startTime: new Date(),
      outputFile: "",
      lifecycle,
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
            expect(queued[0]?.text).toContain("<status>waiting</status>");
            expect(queued[0]?.text).toContain("Build is running.");
            expect(queued[0]?.text).toContain("4 background jobs");
          },
          progressMs: 0,
        },
      ).then((result) => {
        settled = true;
        return result;
      });
      expect(await pending).toMatchObject({
        success: true,
        report: "Build is running.\n\nBuild passed.",
      });
      expect(poll).toBe(4);
      expect(statuses).toEqual([
        "starting",
        "running",
        "idle",
        "running",
        "completed",
      ]);
    } finally {
      backgroundTasks.delete(SUBAGENT);
      setMessageQueueAdder(null);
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

test("TaskStop aborts a detached listener turn and cleans up by conversation", async () => {
  const subagentId = "subagent-detached-stop";
  const taskId = "task-detached-stop";
  const parentAgentId = "agent-parent";
  const conversationId = "conv-detached";
  const abortController = new AbortController();
  const dequeue = spyOn(
    enqueueApi,
    "dequeueConversationMessage",
  ).mockResolvedValue({
    status: "dequeued",
  } as Awaited<ReturnType<typeof enqueueApi.dequeueConversationMessage>>);
  const abortScopes: unknown[] = [];
  const wakeScopes: unknown[] = [];
  const unregister = registerLocalSubagentStop("conn-detached", (command) =>
    stopListenerConversation(
      command,
      async (scope) => {
        abortScopes.push(scope);
        return true;
      },
      {
        cancelWakes: async (scope) => {
          wakeScopes.push(scope);
        },
      },
    ),
  );
  try {
    registerSubagent(subagentId, "explore", "detached stop", undefined, true);
    const task = {
      description: "detached stop",
      subagentType: "explore",
      subagentId,
      status: "running" as const,
      startTime: new Date(),
      outputFile: "",
      abortController,
    };
    backgroundTasks.set(taskId, task);
    const result = collectRemoteTurnResult(
      {
        status: "queued",
        agent_id: null,
        parent_agent_id: parentAgentId,
        connection_id: "conn-detached",
        conversation_id: conversationId,
        client_message_id: "message-detached",
        workflow_id: "workflow-detached",
        super_run_id: "sr-1",
      },
      { displayedToolCalls: new Set() } as ExecutionState,
      subagentId,
      abortController.signal,
      {
        exact: async () => superRun([]),
      },
    );
    const active = backgroundTasks.get(taskId);
    if (!active) throw new Error("Missing background task");
    active.completion = result.then(() => {});
    expect(
      getSubagents().find((child) => child.id === subagentId),
    ).toMatchObject({
      agentId: null,
      conversationId,
    });
    expect(await task_stop({ task_id: taskId })).toEqual({ killed: true });
    expect(await result).toMatchObject({ success: false, conversationId });
    expect(abortScopes).toEqual([
      {
        agent_id: null,
        conversation_id: conversationId,
        acting_user_id: undefined,
      },
    ]);
    expect(wakeScopes).toEqual([{ agentId: parentAgentId, conversationId }]);
    expect(dequeue).toHaveBeenCalledTimes(1);
    expect(active.status).toBe("failed");
  } finally {
    abortController.abort();
    unregister();
    dequeue.mockRestore();
    backgroundTasks.delete(taskId);
    clearSubagentsByIds([subagentId]);
  }
});

test.each(["startup failure", "same run completes", "wake-up run"] as const)(
  "a child send publishes one terminal result after %s",
  async (scenario) => {
    const starts = scenario !== "startup failure";
    const wakes = scenario === "wake-up run";
    const statuses: SubagentRowStatus[] = [];
    const queued: QueuedMessage[] = [];
    const receipt: EnqueueReceipt = {
      status: "queued",
      agent_id: "agent-child",
      conversation_id: "conv-child",
      super_run_id: "sr-1",
      client_message_id: "message-child",
      workflow_id: "workflow-child",
    };
    let finished!: () => void;
    const terminal = new Promise<void>((resolve) => {
      finished = resolve;
    });
    setMessageQueueAdder((message) => {
      queued.push(message);
      if (/<status>(completed|failed)<\/status>/.test(message.text)) finished();
    });
    let poll = 0;
    const subagentId = trackChildSend({
      receipt,
      child: { name: "child", type: "general-purpose" },
      prompt: "Check the build",
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      persistRun: ({ status }) => statuses.push(status),
      waitDeps: {
        exact: async () => {
          if (!starts)
            return { ...superRun([]), errored_at: "2026-11-01T10:00:00Z" };
          return ++poll <= 2
            ? superRun(["run-1"])
            : superRun(wakes ? ["run-2", "run-1"] : ["run-1"], true);
        },
        run: async (id) => ({ id, status: "completed" }) as Run,
        messages: async (id) => [
          say(id, 1, id === "run-1" ? "The build is running." : "It passed."),
        ],
        runtimeStatus: async () => ({
          conversation_id: receipt.conversation_id,
          state: "ACTIVE",
          loop_state: { status: "WAITING_ON_INPUT" },
          active_run_ids: [],
          active_bash_count: 1,
          last_activity_at: 0,
        }),
        progressMs: 0,
        sleep: async () => {},
      },
    });
    try {
      await terminal;
      expect(statuses).toEqual(
        starts
          ? [
              "starting",
              "running",
              "idle",
              ...(wakes ? (["running"] as const) : []),
              "completed",
            ]
          : ["starting", "failed"],
      );
      expect(queued).toHaveLength(starts ? 2 : 1);
      expect(queued.at(-1)).toMatchObject({
        agentId: "agent-parent",
        conversationId: "conv-parent",
      });
      if (starts) {
        const reports = queued.at(-1)?.text;
        expect(reports?.match(/The build is running\./g)).toHaveLength(1);
        if (wakes)
          expect(reports).toContain("The build is running.\n\nIt passed.");
      }
    } finally {
      setMessageQueueAdder(null);
      clearSubagentsByIds([subagentId]);
    }
  },
);

test("a failed remote launch persists starting then failed without becoming active", async () => {
  const statuses: SubagentRowStatus[] = [];
  const lifecycle = new SubagentLifecycle({
    taskId: SUBAGENT,
    description: "remote launch",
    openStatusWriter: (initial) => {
      statuses.push(initial);
      return (status) => statuses.push(status);
    },
  });
  backgroundTasks.set(SUBAGENT, {
    subagentId: SUBAGENT,
    description: "remote launch",
    subagentType: "general-purpose",
    status: "running",
    startTime: new Date(),
    outputFile: "",
    lifecycle,
  });
  try {
    const result = await collectRemoteTurnResult(
      {
        status: "queued",
        agent_id: "agent-1",
        conversation_id: "conv-1",
        super_run_id: "sr-1",
        client_message_id: "message-1",
        workflow_id: "workflow-1",
      },
      { displayedToolCalls: new Set() } as ExecutionState,
      SUBAGENT,
      undefined,
      {
        exact: async () => ({
          ...superRun([]),
          errored_at: "2026-11-01T10:00:00Z",
        }),
      },
    );
    expect(result.success).toBe(false);
    expect(statuses).toEqual(["starting", "failed"]);
  } finally {
    backgroundTasks.delete(SUBAGENT);
  }
});
