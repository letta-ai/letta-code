import { afterEach, expect, spyOn, test } from "bun:test";
import {
  clearAllSubagents,
  getSubagentById,
  updateSubagent,
} from "@/agent/subagent-state";
import * as manager from "@/agent/subagents/manager";
import type { QueuedMessage } from "@/utils/message-queue-bridge";
import {
  __resetClaudeSessionsForTests,
  runClaudeTurn,
} from "./claude-stream-session";
import {
  awaitWithLiveLoop,
  BACKGROUND_TEST_TIMEOUT_MS,
  base,
  SESSION_ID,
  teardownOpenFixtures,
  trackedFixture,
} from "./claude-stream-session.test-helpers";
import { backgroundTasks } from "./process_manager";
import { agent, handoff } from "./subagent-tools";
import { launchSubagent, spawnBackgroundSubagentTask } from "./task";
import { externalWorkerProgressListeners } from "./task-transcript";

afterEach(() => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
  backgroundTasks.clear();
  clearAllSubagents();
});

test(
  "a Claude Code report survives a later wake-up turn in the parent's notifications",
  async () => {
    const fixture = trackedFixture();
    const ready = new Promise<void>((resolve) =>
      fixture.stdin.once("data", () => resolve()),
    );
    const queued: QueuedMessage[] = [];
    const observedStatuses: string[] = [];
    const { taskId, subagentId } = spawnBackgroundSubagentTask({
      subagentType: "claude-code",
      prompt: "research",
      description: "research",
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      openPersistence: () => (initial) => {
        observedStatuses.push(initial);
        return (status) => observedStatuses.push(status);
      },
      deps: {
        addToMessageQueueImpl: (message) => queued.push(message),
        copyGitHubPullRequestTagsImpl: async () => undefined,
        runSubagentStopHooksImpl: async () => undefined as never,
        spawnSubagentImpl: (_type, prompt, _model, subagentId) =>
          runClaudeTurn(
            {
              ...base,
              ...externalWorkerProgressListeners(subagentId),
              prompt,
              sessionId: SESSION_ID,
              lifecycle: [...backgroundTasks.values()].find(
                (task) => task.subagentId === subagentId,
              )?.lifecycle,
            },
            { createTransport: () => fixture.transport },
          ),
      },
    });
    await ready;
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    fixture.emit({
      type: "assistant",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "text", text: "researching" }],
      },
    });

    expect(observedStatuses).toEqual(["starting", "running"]);
    expect(queued).toHaveLength(1);
    const running = queued.shift();
    expect(running?.text).toContain("<status>running</status>");
    expect(running?.text).toContain(
      'terminal="false">researching</assistant-message>',
    );
    fixture.emit({
      type: "assistant",
      message: {
        stop_reason: "end_turn",
        content: [{ type: "text", text: "FULL REPORT" }],
      },
    });
    fixture.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "bash_3",
          task_type: "local_bash",
          description: "grep -r needle .",
        },
      ],
    });
    fixture.emit({
      type: "result",
      uuid: "turn-1",
      is_error: false,
      result: "FULL REPORT",
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens: 4,
      },
    });

    expect(observedStatuses).toEqual(["starting", "running", "idle"]);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toContain(`<task-id>${taskId}</task-id>`);
    expect(queued[0]?.text).toContain("<seq>2</seq>");
    expect(queued[0]?.text).toContain("<status>waiting</status>");
    expect(queued[0]?.text).toContain(
      'Handoff "research" is waiting on 1 background job',
    );
    expect(queued[0]?.text).toContain("<waiting-on>bash_3: grep -r needle .");
    expect(queued[0]?.text).toContain("<result>FULL REPORT</result>");

    fixture.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    });
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    fixture.emit({
      type: "result",
      uuid: "turn-2",
      usage: { input_tokens: 11, output_tokens: 2 },
      is_error: false,
      result: "That is just the grep finishing; nothing changes.",
    });
    await awaitWithLiveLoop(
      backgroundTasks.get(taskId)?.completion ?? Promise.resolve(),
    );

    expect(observedStatuses).toEqual([
      "starting",
      "running",
      "idle",
      "running",
      "completed",
    ]);
    expect(queued).toHaveLength(2);
    const terminal = queued[1]?.text ?? "";
    expect(terminal).toContain("<seq>3</seq>");
    expect(terminal).toContain("<status>completed</status>");
    expect(terminal).toContain('Handoff "research" completed');
    expect(terminal.indexOf("FULL REPORT")).toBeGreaterThan(-1);
    expect(terminal.indexOf("nothing changes")).toBeGreaterThan(
      terminal.indexOf("FULL REPORT"),
    );
    expect(getSubagentById(subagentId)?.totalTokens).toBe(77);
    expect(terminal).toContain("total_tokens: 77");
    expect(terminal).not.toContain("Task");
  },
  BACKGROUND_TEST_TIMEOUT_MS,
);

test("a rejected terminal write still delivers the completed task", async () => {
  const queued: QueuedMessage[] = [];
  const reports: (string | undefined)[] = [];
  const { taskId } = spawnBackgroundSubagentTask({
    subagentType: "claude-code",
    prompt: "research",
    description: "research",
    parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
    openPersistence: () => () => (status) =>
      status === "completed"
        ? Promise.reject(new Error("terminal write exhausted"))
        : undefined,
    onComplete: ({ report }) => {
      reports.push(report);
    },
    deps: {
      addToMessageQueueImpl: (message) => queued.push(message),
      copyGitHubPullRequestTagsImpl: async () => undefined,
      spawnSubagentImpl: async () => ({
        agentId: "worker",
        success: true,
        report: "Research complete",
      }),
    },
  });
  await backgroundTasks.get(taskId)?.completion;
  expect(reports).toEqual(["Research complete"]);
  expect(queued.map(({ text }) => text)).toEqual([
    expect.stringContaining("<status>completed</status>"),
  ]);
});

test("Agent and Handoff share launch slots through startup and release them at completion", async () => {
  const previous = process.env.LETTA_MAX_CONCURRENT_SUBAGENTS;
  process.env.LETTA_MAX_CONCURRENT_SUBAGENTS = "1";
  const done = Promise.withResolvers<void>();
  const spawn = spyOn(manager, "spawnSubagent").mockImplementation(
    async (_type, _prompt, _model, id) => {
      const child = { agentId: "agent-child", conversationId: "conv-child" };
      updateSubagent(id, child);
      await done.promise;
      return { ...child, success: true, report: "done" };
    },
  );
  const args = {
    parentScope: { agentId: "agent-parent", conversationId: "default" },
    description: "Search",
    prompt: "Search",
    agent_id: "agent-child",
    fork_context: false,
  };
  const { description: title, prompt: task, ...shared } = args;
  const toolArgs = { ...shared, title, task };
  const launch = (agentId = "agent-parent") =>
    launchSubagent({
      ...args,
      parentScope: { ...args.parentScope, agentId },
      notifyCaller: true,
    });
  const blocked = {
    status: "error",
    content: expect.stringContaining(
      "Concurrent subagent limit reached (1/1 active)",
    ),
  };
  try {
    await expect(
      launchSubagent({
        ...args,
        signal: AbortSignal.abort(new Error("cancelled before spawn")),
      }),
    ).rejects.toThrow("cancelled before spawn");
    const [first, concurrent] = await Promise.all([
      launch(),
      handoff({ ...toolArgs, harness: "letta" }),
    ]);
    expect(concurrent).toMatchObject(blocked);
    if (!first.success) throw new Error(first.error);
    const task = backgroundTasks.get(first.task_id);
    if (!task?.subagentId) throw new Error("Missing child");
    expect(getSubagentById(task.subagentId)?.status).toBe("pending");
    expect(await agent(toolArgs)).toMatchObject(blocked);
    updateSubagent(task.subagentId, { status: "running" });
    expect(await handoff({ ...toolArgs, harness: "letta" })).toMatchObject(
      blocked,
    );
    expect((await launch("agent-other")).success).toBe(true);
    process.env.LETTA_MAX_CONCURRENT_SUBAGENTS = "0";
    expect((await launch()).success).toBe(true);
    process.env.LETTA_MAX_CONCURRENT_SUBAGENTS = "1";
    done.resolve();
    await Promise.all(
      [...backgroundTasks.values()].map((task) => task.completion),
    );
    expect((await launch()).success).toBe(true);
  } finally {
    done.resolve();
    await Promise.all(
      [...backgroundTasks.values()].map((task) => task.completion),
    );
    spawn.mockRestore();
    if (previous === undefined)
      delete process.env.LETTA_MAX_CONCURRENT_SUBAGENTS;
    else process.env.LETTA_MAX_CONCURRENT_SUBAGENTS = previous;
  }
});
