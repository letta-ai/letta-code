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
    const credentials = spyOn(
      settingsManager,
      "getSettingsWithSecureTokens",
    ).mockResolvedValue({
      ...settingsManager.getSettings(),
      env: { LETTA_API_KEY: "test-api-key" },
    });
    const terminal = Promise.withResolvers<void>();
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          _url: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          const { status } = JSON.parse(String(init?.body));
          if (status === "completed" || status === "failed") terminal.resolve();
          return Response.json({ subagent_id: id });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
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
      await terminal.promise;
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
      credentials.mockRestore();
      if (previousUrl === undefined) delete process.env.LETTA_BASE_URL;
      else process.env.LETTA_BASE_URL = previousUrl;
      if (previousLocal === undefined)
        delete process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
      else process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL = previousLocal;
    }
  },
);
