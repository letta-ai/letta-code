import { afterEach, beforeAll, expect, test } from "bun:test";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { SubagentResult } from "@/agent/subagents";
import type { AgentRuntimeStatusEntry } from "@/backend/api/agents";
import type {
  EnqueueReceipt,
  ExactSuperRun,
} from "@/backend/api/conversation-enqueue";
import { settingsManager } from "@/settings-manager";
import {
  __resetClaudeSessionsForTests,
  runClaudeTurn,
} from "@/tools/impl/claude-stream-session";
import {
  awaitWithLiveLoop,
  base,
  SESSION_ID,
  teardownOpenFixtures,
  trackedFixture,
} from "@/tools/impl/claude-stream-session.test-helpers";
import { createExternalCodingAgentConfig } from "@/tools/impl/external-coding-agent";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { spawnBackgroundSubagentTask } from "@/tools/impl/task";
import { externalWorkerProgressListeners } from "@/tools/impl/task-transcript";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { collectRemoteTurnResult } from "./remote-turn-wait";
import type { ExecutionState } from "./subagent-stream";
import { EARLIER_TURNS_DELIVERED } from "./turn-notifications";

const REPORT = "Full report: the photo post was made by the nightly job.";
const FOLLOW_UP = "That notification is the export finishing; nothing changed.";

const queued: QueuedMessage[] = [];

beforeAll(() => settingsManager.initialize());
afterEach(() => {
  setMessageQueueAdder(null);
  clearPendingMessages();
  queued.length = 0;
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
  backgroundTasks.clear();
});

function runTask(
  run: (subagentId: string) => Promise<SubagentResult>,
): Promise<void> {
  setMessageQueueAdder((message) => queued.push(message));
  const done = Promise.withResolvers<void>();
  spawnBackgroundSubagentTask({
    subagentType: "claude-code",
    config: createExternalCodingAgentConfig("claude-code"),
    prompt: "Find how the photo post was made",
    description: "Find the photo post",
    parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
    deps: {
      spawnSubagentImpl: async (_type, _prompt, _model, subagentId) =>
        run(subagentId),
      addToMessageQueueImpl: (message) => queued.push(message),
      copyGitHubPullRequestTagsImpl: async () => {},
      runSubagentStopHooksImpl: async () => {
        done.resolve();
        return { blocked: false, errored: false, feedback: [], results: [] };
      },
    },
  });
  return done.promise;
}

function notifications() {
  return queued.map((message) => ({
    status: /<status>(\w+)<\/status>/.exec(message.text)?.[1],
    result: /<result>([\s\S]*)<\/result>/.exec(message.text)?.[1] ?? "",
  }));
}

function expectDjSequence(firstStatus: "running" | "waiting") {
  const [first, completed, ...rest] = notifications();
  expect(rest).toEqual([]);
  expect(first?.status).toBe(firstStatus);
  expect(first?.result).toContain(REPORT);
  expect(completed?.status).toBe("completed");
  expect(completed?.result).toContain(FOLLOW_UP);
  expect(completed?.result).toContain(EARLIER_TURNS_DELIVERED);
  expect(completed?.result).not.toContain(REPORT);
}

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

function message(
  id: string,
  second: number,
  type: "assistant_message" | "user_message",
  content: string,
): Message {
  return {
    id,
    date: `2026-11-01T10:00:0${second}.000Z`,
    message_type: type,
    content,
    seq_id: second,
  } as Message;
}

const WAKE =
  "<task-notification><summary>Export finished</summary></task-notification>";

function runRemote(
  subagentId: string,
  runtimeStatus?: () => Promise<AgentRuntimeStatusEntry>,
): Promise<SubagentResult> {
  const polls = [
    superRun(["run-1"]),
    superRun(["run-2", "run-1"]),
    superRun(["run-2", "run-1"], true),
  ];
  let poll = 0;
  return collectRemoteTurnResult(
    {
      status: "queued",
      agent_id: "agent-child",
      conversation_id: "conv-child",
      super_run_id: "sr-1",
    } as EnqueueReceipt,
    { displayedToolCalls: new Set() } as ExecutionState,
    subagentId,
    new AbortController().signal,
    {
      exact: async () =>
        polls[Math.min(poll++, polls.length - 1)] as ExactSuperRun,
      run: async (id) =>
        ({ id, status: "completed", stop_reason: "end_turn" }) as Run,
      listMessages: async (runId) =>
        runId === "run-1"
          ? [message("m1", 1, "assistant_message", REPORT)]
          : [
              message("u1", 2, "user_message", WAKE),
              message("m2", 3, "assistant_message", FOLLOW_UP),
            ],
      ...(runtimeStatus ? { runtimeStatus } : {}),
      pollMs: 0,
      progressMs: 0,
      sleep: async () => {},
    },
  );
}

test("Claude Code: the report turn arrives as waiting, the wake-up turn completes the task", async () => {
  const fixture = trackedFixture();
  const finished = runTask((subagentId) =>
    runClaudeTurn(
      {
        ...base,
        prompt: "work",
        sessionId: SESSION_ID,
        ...externalWorkerProgressListeners(subagentId),
      },
      { createTransport: () => fixture.transport },
    ),
  );
  await Bun.sleep(20);
  fixture.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "bg1", description: "bulk trace export" }],
  });
  fixture.emit({ type: "result", is_error: false, result: REPORT });
  await Bun.sleep(10);
  expect(notifications()).toHaveLength(1);
  expect(notifications()[0]?.result).toContain("- bulk trace export");
  fixture.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [],
  });
  fixture.emit({ type: "stream_event", event: { type: "message_start" } });
  fixture.emit({ type: "result", is_error: false, result: FOLLOW_UP });
  await awaitWithLiveLoop(finished);
  expectDjSequence("waiting");
});

test("remote Letta: a turn before a background wake-up arrives as running even when idle was missed", async () => {
  await runTask((subagentId) => runRemote(subagentId));
  expectDjSequence("running");
});

test("remote Letta: an idle child sends waiting once, then completes", async () => {
  let shells = 1;
  await runTask((subagentId) =>
    runRemote(subagentId, async () => ({
      conversation_id: "conv-child",
      state: "ACTIVE" as const,
      loop_state: { status: "WAITING_ON_INPUT" },
      active_run_ids: [],
      active_bash_count: shells--,
      last_activity_at: 0,
    })),
  );
  expectDjSequence("waiting");
  expect(notifications()[0]?.result).toContain("- 1 background shell command");
});
