import { expect, test } from "bun:test";
import {
  clearSubagentsByIds,
  completeSubagent,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { sessionSubagents } from "@/cli/app/session-subagents";
import { runWithRuntimeContext } from "@/runtime-context";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import { list_agents } from "@/tools/impl/list-agents";
import { projectSubagents } from "@/websocket/listener/subagent-state-cache";
import { createSubagentGroupItem } from "./subagent-aggregation";

test("ListAgents still finds background workers after the terminal groups a listener snapshot", async () => {
  const restore = isolateAmbientLettaTestEnv({
    LETTA_BASE_URL: "http://localhost:8283",
  });
  const scope = { agentId: "parent", conversationId: "launch-group" };
  const ids = ["bg-pending", "bg-running", "bg-done"];
  try {
    for (const id of ids) {
      registerSubagent(id, "worker", id, id, true, false, scope);
    }
    updateSubagent("bg-running", { status: "running" });
    completeSubagent("bg-done", { success: true });

    const snapshot = projectSubagents({
      agent_id: scope.agentId,
      conversation_id: scope.conversationId,
    });
    const group = createSubagentGroupItem(sessionSubagents(snapshot));
    expect(group.agents.map((a) => [a.id, a.status]).sort()).toEqual([
      ["bg-done", "completed"],
      ["bg-pending", "running"],
      ["bg-running", "running"],
    ]);

    const { agents } = await runWithRuntimeContext(scope, () => list_agents());
    expect(agents.map((a) => [a.subagent_id, a.status]).sort()).toEqual([
      ["bg-done", "completed"],
      ["bg-pending", "starting"],
      ["bg-running", "running"],
    ]);
  } finally {
    clearSubagentsByIds(ids);
    restore();
  }
});
