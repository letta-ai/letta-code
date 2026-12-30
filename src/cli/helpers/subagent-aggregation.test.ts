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
import { commitSubagentGroup } from "./subagent-aggregation";

test("ListAgents still sees active workers after the TUI commits their launch receipts", async () => {
  const restore = isolateAmbientLettaTestEnv({
    LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1",
  });
  const scope = { agentId: "parent", conversationId: "dispatch" };
  const ids = ["starting", "running", "completed", "failed"];
  try {
    const calls = ids.map((id) => {
      const toolCallId = `call-${id}`;
      registerSubagent(
        id,
        "general-purpose",
        id,
        toolCallId,
        true,
        false,
        scope,
      );
      return { lineId: toolCallId, toolCallId };
    });
    updateSubagent("running", { status: "running" });
    completeSubagent("completed", { success: true });
    completeSubagent("failed", { success: false });

    const group = commitSubagentGroup(calls);
    const { agents } = await runWithRuntimeContext(scope, () =>
      list_agents({}),
    );

    expect(group.agents.map((agent) => agent.id)).toEqual(ids);
    const activeIds = ["running", "starting"];
    expect(agents.map((agent) => agent.subagent_id).sort()).toEqual(activeIds);
    expect(
      getActiveBackgroundAgents()
        .filter((agent) => ids.includes(agent.id))
        .map((agent) => agent.id)
        .sort(),
    ).toEqual(activeIds);
  } finally {
    clearSubagentsByIds(ids);
    restore();
  }
});
