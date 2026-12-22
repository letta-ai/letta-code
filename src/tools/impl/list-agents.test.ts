import { expect, spyOn, test } from "bun:test";
import { LETTA_CLOUD_API_URL } from "@/auth/oauth";
import * as request from "@/backend/api/request";
import { runWithRuntimeContext } from "@/runtime-context";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import { list_agents } from "./list-agents";

test("ListAgents preserves server URLs and returns null for missing links", async () => {
  const restore = isolateAmbientLettaTestEnv({
    LETTA_BASE_URL: LETTA_CLOUD_API_URL,
  });
  const url = "https://example.com/chat/parent?conversation=abc&session=xyz";
  const api = spyOn(request, "apiRequest").mockResolvedValue([
    { subagent_id: "linked", worker_session_id: "xyz@worker", url },
    { subagent_id: "unlinked", url: null },
    { subagent_id: "legacy" },
  ]);
  try {
    const { agents } = await runWithRuntimeContext(
      { agentId: "parent", conversationId: "abc" },
      () => list_agents(),
    );
    expect(agents).toMatchObject([
      { subagent_id: "linked", agent_id: "xyz@worker", url },
      { subagent_id: "unlinked", url: null },
      { subagent_id: "legacy", url: null },
    ]);
  } finally {
    api.mockRestore();
    restore();
  }
});
