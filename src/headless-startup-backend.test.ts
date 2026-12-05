import { expect, spyOn, test } from "bun:test";
import { SUBAGENT_REASONING_EFFORT_ENV } from "@/agent/subagents/reasoning-effort";
import { APIBackend } from "@/backend";
import { openHeadlessConversation } from "./headless-startup-backend";

test("opens a newly created ephemeral subagent without updating model settings", async () => {
  const backend = new APIBackend();
  const retrieveConversation = spyOn(
    backend,
    "retrieveConversation",
  ).mockRejectedValue(new Error("Unexpected conversation lookup"));
  const updateConversation = spyOn(
    backend,
    "updateConversation",
  ).mockRejectedValue(new Error("Unexpected conversation update"));
  const previousEffort = process.env[SUBAGENT_REASONING_EFFORT_ENV];
  process.env[SUBAGENT_REASONING_EFFORT_ENV] = "xhigh";
  try {
    const opened = await openHeadlessConversation({
      backend,
      startupBackend: backend,
      agentId: "conv-child",
      ephemeralConversationId: "conv-child",
      forceNewConversation: false,
      hideNewConversation: false,
      isSubagent: true,
    });
    expect(opened).toEqual({ id: "conv-child", reason: "new" });
    expect(retrieveConversation).not.toHaveBeenCalled();
    expect(updateConversation).not.toHaveBeenCalled();
  } finally {
    if (previousEffort === undefined) {
      delete process.env[SUBAGENT_REASONING_EFFORT_ENV];
    } else {
      process.env[SUBAGENT_REASONING_EFFORT_ENV] = previousEffort;
    }
  }
});
