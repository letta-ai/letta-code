import { expect, spyOn, test } from "bun:test";
import {
  clearSubagentsByIds,
  completeSubagent,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { LETTA_CLOUD_API_URL } from "@/auth/oauth";
import { settingsManager } from "@/settings-manager";
import { createLaunchSubagentPersistence } from "./subagent-persistence";

test.each([true, false])(
  "serializes startup and terminal status across session discovery (output: %s)",
  async (output) => {
    await settingsManager.initialize();
    const id = "subagent-observed";
    const previousUrl = process.env.LETTA_BASE_URL;
    const previousLocal = process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
    process.env.LETTA_BASE_URL = LETTA_CLOUD_API_URL;
    delete process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ subagent_id: id }),
    );
    try {
      const scope = { agentId: "parent", conversationId: "conv-parent" };
      const observe = createLaunchSubagentPersistence(
        scope,
        {},
        "work",
        "prompt",
        "claude-code",
        false,
      );
      registerSubagent(
        id,
        "claude-code",
        "work",
        undefined,
        true,
        false,
        scope,
      );
      if (!observe) throw new Error("Expected cloud observer");
      const lifecycle = new SubagentLifecycle({
        taskId: id,
        description: "work",
        openStatusWriter: observe(id),
      });
      updateSubagent(id, { agentId: "claude_session", status: "running" });
      if (output) lifecycle.handle({ type: "model_output" });
      lifecycle.settle({ success: output, report: "" });
      completeSubagent(id, { success: output });
      await Bun.sleep(0);
      const writes = fetch.mock.calls.map(
        ([, init]) =>
          JSON.parse(String(init?.body)).status as string | undefined,
      );
      expect(writes).toEqual(
        output
          ? ["starting", "starting", undefined, "running", "completed"]
          : ["starting", "starting", undefined, "failed"],
      );
    } finally {
      clearSubagentsByIds([id]);
      fetch.mockRestore();
      if (previousUrl === undefined) delete process.env.LETTA_BASE_URL;
      else process.env.LETTA_BASE_URL = previousUrl;
      if (previousLocal === undefined)
        delete process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
      else process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL = previousLocal;
    }
  },
);
