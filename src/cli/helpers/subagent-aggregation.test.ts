import { expect, test } from "bun:test";
import {
  clearSubagentsByIds,
  completeSubagent,
  getActiveBackgroundAgents,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { runWithRuntimeContext } from "@/runtime-context";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import { list_agents } from "@/tools/impl/list-agents";
import {
  createSubagentGroupItem,
  finalizeSubagentGroup,
} from "./subagent-aggregation";

test("ListAgents still finds background workers after their launch group commits", async () => {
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

    const group = createSubagentGroupItem(
      ids.map((id) => ({ lineId: id, toolCallId: id })),
    );
    finalizeSubagentGroup(group);

    const { agents } = await runWithRuntimeContext(scope, () => list_agents());
    expect(agents.map((a) => [a.subagent_id, a.status]).sort()).toEqual([
      ["bg-pending", "starting"],
      ["bg-running", "running"],
    ]);
    expect(getActiveBackgroundAgents().map((a) => a.id)).toEqual(
      expect.arrayContaining(["bg-pending", "bg-running"]),
    );
  } finally {
    clearSubagentsByIds(ids);
    restore();
  }
});
