import { expect, test } from "bun:test";
import {
  clearAllSubagents,
  registerSubagent,
  subscribeToSubagentOwners,
  updateSubagent,
} from "@/agent/subagent-state";
import {
  backgroundTasks,
  clearBackgroundTaskCleanup,
  scheduleBackgroundTaskCleanup,
} from "@/tools/impl/process_manager";
import { buildBackgroundProcessSnapshot } from "./background-process-snapshot";
import {
  projectSubagents,
  shouldEmitSubagentSnapshot,
} from "./subagent-state-cache";

test("owner changes invalidate only the affected projections and each recipient sees its own revision", () => {
  const a = { agent_id: "agent", conversation_id: "a" },
    b = { agent_id: "agent", conversation_id: "b" };
  const audience = {},
    peer = {};
  const touched: string[] = [];
  const unsubscribe = subscribeToSubagentOwners((scope) =>
    touched.push(scope.conversation_id),
  );
  try {
    for (const scope of [a, b])
      registerSubagent(
        scope.conversation_id,
        "child",
        "task",
        undefined,
        true,
        false,
        { agentId: scope.agent_id, conversationId: scope.conversation_id },
      );
    const first = projectSubagents(a),
      other = projectSubagents(b);
    expect(
      shouldEmitSubagentSnapshot(audience, a, first, { onlyIfChanged: true }),
    ).toBe(true);
    expect(
      shouldEmitSubagentSnapshot(audience, a, projectSubagents(a), {
        onlyIfChanged: true,
      }),
    ).toBe(false);
    expect(
      shouldEmitSubagentSnapshot(peer, a, first, { onlyIfChanged: true }),
    ).toBe(true);
    updateSubagent("a", { hasModelOutput: true });
    expect(projectSubagents(a)).toBe(first);
    touched.length = 0;
    updateSubagent("a", { totalTokens: 10 });
    expect(touched).toEqual(["a"]);
    expect(projectSubagents(b)).toBe(other);
    expect(projectSubagents(a)).not.toBe(first);
    touched.length = 0;
    updateSubagent("a", { parentConversationId: "b" });
    expect(touched).toEqual(["a", "b"]);
    expect(
      projectSubagents(b)
        .map((s) => s.subagent_id)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(projectSubagents(a)).toHaveLength(0);
    expect(
      shouldEmitSubagentSnapshot(audience, a, projectSubagents(a), {
        onlyIfChanged: true,
      }),
    ).toBe(true);
  } finally {
    unsubscribe();
    clearAllSubagents();
  }
});

test("live snapshots include the launch tool only for Dispatch subagents", () => {
  const scope = { agent_id: "agent", conversation_id: "parent" };
  const parentScope = { agentId: "agent", conversationId: "parent" };

  try {
    registerSubagent(
      "local",
      "Agent",
      "local work",
      undefined,
      true,
      false,
      parentScope,
      undefined,
      undefined,
      "dispatch",
    );
    registerSubagent(
      "external",
      "Handoff",
      "external work",
      undefined,
      true,
      false,
      parentScope,
    );
    updateSubagent("local", { status: "running" });
    updateSubagent("external", { status: "running" });

    const snapshots = projectSubagents(scope);
    expect(snapshots.find((s) => s.subagent_id === "local")).toHaveProperty(
      "launch_tool",
      "dispatch",
    );
    const external = snapshots.find((s) => s.subagent_id === "external");
    expect(external).toBeDefined();
    expect(external).not.toHaveProperty("launch_tool");
  } finally {
    clearAllSubagents();
  }
});

test("task projections retain wildcard addressing and invalidate on in-place completion", () => {
  const task = {
    description: "work",
    subagentType: "test",
    subagentId: "child",
    startTime: new Date(),
    outputFile: "",
    status: "running" as const,
    runtimeScope: { agentId: "agent", conversationId: "conv" },
  };
  backgroundTasks.set("task", task);
  try {
    const first = buildBackgroundProcessSnapshot("agent", "conv");
    expect(buildBackgroundProcessSnapshot(null, "conv")).toEqual(first);
    expect(buildBackgroundProcessSnapshot("agent", "conv")).toBe(first);
    expect(first.map((t) => t.process_id)).toContain("task");
    const entry = backgroundTasks.get("task")!;
    entry.status = "completed";
    scheduleBackgroundTaskCleanup("task");
    expect(buildBackgroundProcessSnapshot("agent", "conv")).toEqual([]);
    expect(buildBackgroundProcessSnapshot(null, "conv")).toEqual([]);
  } finally {
    clearBackgroundTaskCleanup("task");
    backgroundTasks.delete("task");
  }
});
