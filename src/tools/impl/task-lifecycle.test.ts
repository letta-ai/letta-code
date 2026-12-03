import { afterEach, expect, test } from "bun:test";
import { clearSubagentsByIds } from "@/agent/subagent-state";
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
import { backgroundTasks, clearBackgroundTaskCleanup } from "./process_manager";
import { spawnBackgroundSubagentTask } from "./task";

let spawnedTask: { taskId: string; subagentId: string } | undefined;

afterEach(async () => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
  if (spawnedTask) {
    const { taskId, subagentId } = spawnedTask;
    spawnedTask = undefined;
    await awaitWithLiveLoop(
      backgroundTasks.get(taskId)?.completion ?? Promise.resolve(),
    );
    clearBackgroundTaskCleanup(taskId);
    backgroundTasks.delete(taskId);
    clearSubagentsByIds([subagentId]);
  }
});

test(
  "a Claude Code report survives a later wake-up turn in the parent's notifications",
  async () => {
    const fixture = trackedFixture();
    const queued: QueuedMessage[] = [];
    const observedStatuses: string[] = [];
    spawnedTask = spawnBackgroundSubagentTask({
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
    const { taskId } = spawnedTask;
    await Bun.sleep(0);
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    fixture.emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "researching" }] },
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
    });
    await Bun.sleep(5);

    expect(observedStatuses).toEqual(["starting", "running", "idle"]);
    expect(queued).toHaveLength(2);
    expect(queued.at(0)?.text).toContain("<status>active</status>");
    expect(queued.at(0)?.text).toContain("<seq>1</seq>");
    expect(queued[1]?.text).toContain(`<task-id>${taskId}</task-id>`);
    expect(queued[1]?.text).toContain("<seq>2</seq>");
    expect(queued[1]?.text).toContain("<status>waiting</status>");
    expect(queued[1]?.text).toContain(
      'Agent "research" is waiting on 1 background job',
    );
    expect(queued[1]?.text).toContain("<waiting-on>bash_3: grep -r needle .");
    expect(queued[1]?.text).toContain("<result>FULL REPORT</result>");

    fixture.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    });
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    fixture.emit({
      type: "result",
      uuid: "turn-2",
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
    expect(queued).toHaveLength(3);
    const terminal = queued[2]?.text ?? "";
    expect(terminal).toContain("<seq>3</seq>");
    expect(terminal).toContain("<status>completed</status>");
    expect(terminal).toContain('Agent "research" completed');
    expect(terminal.indexOf("FULL REPORT")).toBeGreaterThan(-1);
    expect(terminal.indexOf("nothing changes")).toBeGreaterThan(
      terminal.indexOf("FULL REPORT"),
    );
    expect(terminal).toContain("<usage>");
    expect(terminal).not.toContain("Task");
  },
  BACKGROUND_TEST_TIMEOUT_MS,
);
