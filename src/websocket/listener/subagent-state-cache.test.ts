import { expect, test } from "bun:test";
import {
  clearAllSubagents,
  registerSubagent,
  subscribeToSubagentOwners,
  updateSubagent,
} from "@/agent/subagent-state";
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
