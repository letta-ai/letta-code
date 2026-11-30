import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  clearSubagentsByIds,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { waitForBackgroundSubagentLink } from "@/agent/subagents/background-link";
import { settingsManager } from "@/settings-manager";
import type { QueuedMessage } from "@/utils/message-queue-bridge";
import { buildClaudeStreamArgs } from "./claude-stream-session";
import { backgroundTasks } from "./process_manager";
import { spawnBackgroundSubagentTask } from "./task";
import { recordTaskSummary, resolveTaskInput } from "./task-summary";

describe("task description as the scoped task", () => {
  test("a forked agent without a prompt takes the description as its assignment", () => {
    expect(
      resolveTaskInput({ description: "Fix websocket reconnect hang" }, true),
    ).toEqual({
      description: "Fix websocket reconnect hang",
      prompt: "Fix websocket reconnect hang",
    });
    expect(resolveTaskInput({ description: "Fix hang" }, false)).toEqual({
      error:
        "prompt is required unless the agent forks this conversation (fork_context)",
    });
    expect(resolveTaskInput({ prompt: "go" }, true)).toEqual({
      error: "description is required",
    });
  });

  test("writes the description as the new conversation's summary", async () => {
    const updates: Array<[string, unknown]> = [];
    const backend = {
      updateConversation: async (id: string, body: unknown) => {
        updates.push([id, body]);
        return {} as never;
      },
    };
    await recordTaskSummary(
      "conv-1",
      " Fix websocket reconnect hang ",
      backend,
    );
    await recordTaskSummary("default", "Ignored", backend);
    await recordTaskSummary(null, "Ignored", backend);
    await recordTaskSummary("conv-2", "Best effort", {
      updateConversation: async () => Promise.reject(new Error("down")),
    });
    expect(updates).toEqual([
      ["conv-1", { summary: "Fix websocket reconnect hang" }],
    ]);
  });

  test("records the summary when the conversation ID arrives after the agent URL", async () => {
    const id = crypto.randomUUID();
    registerSubagent(id, "general-purpose", "Fix reconnect hang");
    updateSubagent(id, { agentURL: "https://example.com/agents/agent-1" });
    const updates: Array<[string, unknown]> = [];
    try {
      const ready = waitForBackgroundSubagentLink(id, 500).then(
        (conversationId) => {
          return recordTaskSummary(conversationId, "Fix reconnect hang", {
            updateConversation: async (conversationId, body) => {
              updates.push([conversationId, body]);
              return { id: conversationId, agent_id: "agent-1" };
            },
          });
        },
      );
      await Bun.sleep(0);
      updateSubagent(id, { conversationId: "conv-1" });
      await ready;
      expect(updates).toEqual([["conv-1", { summary: "Fix reconnect hang" }]]);
    } finally {
      clearSubagentsByIds([id]);
    }
  });

  test("names a new Claude Code session, not a resumed one", () => {
    const name = "Fix websocket reconnect hang";
    expect(
      buildClaudeStreamArgs({ sessionId: "s", sessionName: name }),
    ).toContain(name);
    expect(
      buildClaudeStreamArgs({ resumeSessionId: "s", sessionName: name }),
    ).not.toContain("--name");
  });
});

test.each(
  (
    [
      ["codex", true, false, true],
      ["general-purpose", true, false, true],
      ["fork", true, false, true],
      ["codex", false, false, false],
      ["codex", true, true, false],
      ["recall", true, false, false],
    ] as const
  ).map((entry) => [entry] as const),
)(
  "scopes the queued access check to successful, active coding tasks (%j)",
  async ([subagentType, success, stopped, expected]) => {
    settingsManager.initialize();
    const queued = Promise.withResolvers<QueuedMessage>();
    const result = Promise.withResolvers<{
      agentId: string;
      report: string;
      success: boolean;
    }>();
    const task = spawnBackgroundSubagentTask({
      subagentType,
      prompt: "Implement a code change",
      description: "Complete a task",
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      deps: {
        spawnSubagentImpl: () => result.promise,
        copyGitHubPullRequestTagsImpl: async () => {},
        addToMessageQueueImpl: queued.resolve,
        runSubagentStopHooksImpl: async () => ({
          blocked: false,
          errored: false,
          feedback: [],
          results: [],
        }),
      },
    });

    try {
      if (stopped) backgroundTasks.get(task.taskId)?.abortController?.abort();
      result.resolve({
        agentId: "agent-child",
        report: "Work complete",
        success,
      });
      const message = await queued.promise;
      expect(message.text).toContain("<task-notification>");
      const content = JSON.stringify(message.content);
      expect(
        content.includes("Before you tell someone a step still needs them"),
      ).toBe(expected);
    } finally {
      backgroundTasks.delete(task.taskId);
      clearSubagentsByIds([task.subagentId]);
      rmSync(task.outputFile, { force: true });
    }
  },
);
