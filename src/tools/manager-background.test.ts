import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { clearSubagentsByIds } from "@/agent/subagent-state";
import { emptyEventEmissionResult, type ModEvents } from "@/mods/event-emitter";
import { formatTaskLaunch } from "@/tools/impl/format-task-launch";
import {
  backgroundProcesses,
  backgroundTasks,
  clearBackgroundProcessCleanup,
  clearBackgroundTaskCleanup,
  subscribeToBackgroundProcessState,
} from "@/tools/impl/process_manager";
import { spawnBackgroundSubagentTask } from "@/tools/impl/task";
import {
  executeTool,
  getExecutionContextById,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";

const contexts: string[] = [];
const existingEntries = new Set<string>();
beforeEach(() => {
  existingEntries.clear();
  for (const id of backgroundProcesses.keys()) existingEntries.add(id);
});
afterEach(() => {
  for (const id of contexts.splice(0)) releaseToolExecutionContext(id);
  setMessageQueueAdder(null);
  clearPendingMessages();
  for (const [id, entry] of backgroundProcesses) {
    if (existingEntries.has(id)) continue;
    clearBackgroundProcessCleanup(id);
    if (entry.outputFile) rmSync(entry.outputFile, { force: true });
    backgroundProcesses.delete(id);
  }
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function prepare(
  name: "TaskStop" | "Edit" | "Handoff" | "Agent" | "WatchPR",
  fn: () => Promise<unknown>,
  events?: ModEvents,
) {
  const prepared = await prepareToolExecutionContextForSpecificTools([name], {
    runtimeContext: {
      agentId: "agent-budget",
      conversationId: "conv-budget",
      foregroundYieldMs: 1000,
    },
    modEvents: events,
  });
  contexts.push(prepared.contextId);
  const context = getExecutionContextById(prepared.contextId);
  const tool = context?.toolRegistry.get(name);
  if (!context || !tool) throw new Error("Missing test tool");
  context.toolRegistry.set(name, { ...tool, fn });
  return { toolContextId: prepared.contextId };
}

function backgroundEntry(receipt: { toolReturn: unknown }) {
  const id = String(receipt.toolReturn).match(/task ID: (\S+)/)?.[1];
  const entry = id ? backgroundProcesses.get(id) : undefined;
  if (!id || !entry) throw new Error("Missing returned background task");
  return [id, entry] as const;
}

describe("shared executor background boundary", () => {
  test.each(["Handoff", "Agent"] as const)(
    "%s retains a late launch receipt and only wakes for the child result",
    async (name) => {
      const launch = deferred<unknown>();
      const finish = deferred<void>();
      const notifications: QueuedMessage[] = [];
      setMessageQueueAdder((message) => notifications.push(message));
      const options = await prepare(name, () => launch.promise);
      const receipt = await executeTool(name, {}, options);
      const [, entry] = backgroundEntry(receipt);
      const task = spawnBackgroundSubagentTask({
        subagentType: "fork",
        description: "Research",
        prompt: "Research",
        parentScope: { agentId: "agent-budget", conversationId: "conv-budget" },
        deps: {
          spawnSubagentImpl: async () => {
            await finish.promise;
            return { success: true, agentId: "worker", report: "Findings" };
          },
          copyGitHubPullRequestTagsImpl: async () => undefined,
        },
      });
      const completed = deferred<void>();
      const unsubscribe = subscribeToBackgroundProcessState(() => {
        if (entry.status === "completed") setImmediate(completed.resolve);
      });
      try {
        launch.resolve(
          formatTaskLaunch({
            success: true,
            task_id: task.taskId,
            output_file: task.outputFile,
            agent_id: "agent-child",
            conversation_id: "conv-child",
          }),
        );
        await completed.promise;
        const output = readFileSync(entry.outputFile as string, "utf8");
        expect(receipt.toolReturn).toContain(entry.outputFile as string);
        expect(output).toContain(task.taskId);
        expect(output).toContain("agent-child");
        expect(output).toContain("conv-child");
        expect(output).toContain("notified automatically");
        expect(output).toContain("<task-notification>");
        expect(output).toContain("No need to poll or sleep-wait");
        expect(output).not.toContain("To see what it is doing meanwhile");
        expect(notifications).toHaveLength(0);
        finish.resolve();
        await backgroundTasks.get(task.taskId)?.completion;
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.text).toContain("Findings");
        expect(notifications[0]?.text).toContain(
          `<task-id>${task.taskId}</task-id>`,
        );
      } finally {
        unsubscribe();
        finish.resolve();
        await backgroundTasks.get(task.taskId)?.completion;
        clearBackgroundTaskCleanup(task.taskId);
        backgroundTasks.delete(task.taskId);
        clearSubagentsByIds([task.subagentId]);
      }
    },
  );

  test("a late launch error wakes the parent", async () => {
    const launch = deferred<unknown>();
    const notification = deferred<QueuedMessage>();
    setMessageQueueAdder(notification.resolve);
    const options = await prepare("Handoff", () => launch.promise);
    await executeTool("Handoff", {}, options);
    launch.resolve(
      formatTaskLaunch({ success: false, error: "Launch failed" }),
    );
    const { text } = await notification.promise;
    expect(text).toContain("<status>failed</status>");
    expect(text).toContain("Launch failed");
  });

  test("a late WatchPR snapshot still wakes the parent", async () => {
    const snapshot = deferred<unknown>();
    const notification = deferred<QueuedMessage>();
    setMessageQueueAdder(notification.resolve);
    const options = await prepare("WatchPR", () => snapshot.promise);
    await executeTool("WatchPR", {}, options);
    snapshot.resolve(
      "WatchPR started (task monitor_1). Current state: conflict",
    );
    expect((await notification.promise).text).toContain("conflict");
  });

  test("TaskStop uses the conversation budget and notifies with the real late result", async () => {
    const done = deferred<unknown>();
    const notifications: QueuedMessage[] = [];
    setMessageQueueAdder((message) => notifications.push(message));
    const options = await prepare("TaskStop", () => done.promise);
    const result = await executeTool("TaskStop", {}, options);
    expect(result.status).toBe("success");
    expect(notifications).toHaveLength(0);
    done.resolve({ killed: true });
    for (let i = 0; i < 20 && !notifications.length; i++) await Bun.sleep(5);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      agentId: "agent-budget",
      conversationId: "conv-budget",
      kind: "task_notification",
    });
    expect(notifications[0]?.text).toContain("Process killed successfully");
  });

  test("a replaced listener guard drops the late client-tool notification", async () => {
    const done = deferred<unknown>();
    const barrier = deferred<boolean>();
    const notifications: QueuedMessage[] = [];
    setMessageQueueAdder((message) => notifications.push(message));
    const options = await prepare("TaskStop", () => done.promise);
    const context = getExecutionContextById(options.toolContextId);
    if (!context) throw new Error("Missing context");
    let checked = false;
    context.shouldEnqueueBackground = () => {
      checked = true;
      return barrier.promise;
    };
    const receipt = await executeTool("TaskStop", {}, options);
    done.resolve({ killed: true });
    await Bun.sleep(10);
    expect(checked).toBe(true);
    expect(notifications).toHaveLength(0);
    barrier.resolve(false);
    await Bun.sleep(10);
    expect(backgroundEntry(receipt)[1].status).toBe("completed");
    expect(notifications).toHaveLength(0);
  });

  test("a client-local MCP executor yields without listener opt-in", async () => {
    const done = deferred<{
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    }>();
    const notifications: QueuedMessage[] = [];
    setMessageQueueAdder((message) => notifications.push(message));
    const options = await prepare("TaskStop", async () => ({}));
    const context = getExecutionContextById(options.toolContextId);
    if (!context) throw new Error("Missing context");
    context.externalTools.set("mcp__example__lookup", {
      name: "mcp__example__lookup",
      description: "Lookup",
      parameters: {},
      executor: () => done.promise,
    });
    const result = await executeTool("mcp__example__lookup", {}, options);
    expect(result.status).toBe("success");
    expect(notifications).toHaveLength(0);
    done.resolve({
      content: [{ type: "text", text: "lookup finished" }],
      isError: false,
    });
    for (let i = 0; i < 20 && !notifications.length; i++) await Bun.sleep(5);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.text).toContain("lookup finished");
  });

  test("waiting before permission/execution does not spend the tool budget", async () => {
    const approval = deferred<void>();
    const done = deferred<unknown>();
    let started = false;
    let returned = false;
    const notifications: QueuedMessage[] = [];
    setMessageQueueAdder((message) => notifications.push(message));
    const options = await prepare(
      "TaskStop",
      () => {
        started = true;
        return done.promise;
      },
      {
        hasHandlers: () => false,
        emit: async (name) => {
          if (name === "tool_start") await approval.promise;
          return emptyEventEmissionResult(name);
        },
      },
    );
    const pending = executeTool("TaskStop", {}, options).then((result) => {
      returned = true;
      return result;
    });
    await Bun.sleep(1100);
    expect(started).toBe(false);
    expect(returned).toBe(false);
    approval.resolve();
    await Bun.sleep(100);
    expect(started).toBe(true);
    expect(returned).toBe(false);
    done.resolve({ killed: true });
    await pending;
    expect(notifications).toHaveLength(0);
  });
});
