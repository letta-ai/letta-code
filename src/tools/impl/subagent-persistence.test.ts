import { expect, jest, spyOn, test } from "bun:test";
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

test.each([
  { output: true, harness: "letta", launchTool: "dispatch" as const },
  { output: false, harness: "claude-code", launchTool: undefined },
  {
    output: false,
    harness: "claude-code",
    launchTool: undefined,
    heartbeat: true,
  },
])(
  "serializes startup and terminal status across session discovery (%j)",
  async ({ output, harness, launchTool, heartbeat }) => {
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
    const linked = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const beat = Promise.withResolvers<void>();
    let runningWrites = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          _url: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          const payload = JSON.parse(String(init?.body));
          if (payload.worker_session_id) linked.resolve();
          if (payload.status === "running") {
            runningWrites++;
            if (runningWrites === 1) observed.resolve();
            else beat.resolve();
          }
          if (payload.status === "completed" || payload.status === "failed")
            terminal.resolve();
          return Response.json({ subagent_id: id });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    if (heartbeat) jest.useFakeTimers();
    try {
      const scope = { agentId: "parent", conversationId: "conv-parent" };
      const observe = createLaunchSubagentPersistence(
        scope,
        {},
        "work",
        "prompt",
        harness,
        false,
        undefined,
        undefined,
        launchTool,
        heartbeat ? { workerDevice: "worker" } : undefined,
      );
      registerSubagent(id, harness, "work", undefined, true, false, scope);
      if (!observe) throw new Error("Expected cloud observer");
      const lifecycle = new SubagentLifecycle({
        taskId: id,
        description: "work",
        openStatusWriter: observe(id),
      });
      updateSubagent(id, { agentId: "agent-worker", status: "running" });
      if (output) lifecycle.handle({ type: "model_output" });
      if (heartbeat) {
        await linked.promise;
        lifecycle.handle({ type: "model_output" });
        await observed.promise;
        jest.advanceTimersByTime(60_000);
        await beat.promise;
      }
      lifecycle.settle({
        success: output,
        report: "",
        ...(heartbeat && { error: "Worker failed", errorCode: "worker_error" }),
      });
      completeSubagent(id, { success: output });
      await terminal.promise;
      const [, post] = fetch.mock.calls[0] ?? [];
      expect(JSON.parse(String(post?.body))).toMatchObject({ harness });
      expect(JSON.parse(String(post?.body)).launch_tool).toBe(launchTool);
      const writes = fetch.mock.calls.map(([, init]) =>
        JSON.parse(String(init?.body)),
      );
      if (heartbeat) {
        const initial = writes.find((write) => write.run_start);
        expect(initial).toMatchObject({
          status: "starting",
          expected_run_id: null,
        });
        expect(writes).toContainEqual({
          run_id: initial.run_id,
          worker_session_id: "agent-worker@worker",
        });
        expect(writes.filter((write) => write.status === "running")).toEqual([
          { run_id: initial.run_id, status: "running" },
          { run_id: initial.run_id, status: "running" },
        ]);
        expect(writes.at(-1)).toMatchObject({
          run_id: initial.run_id,
          status: "failed",
          error_code: "worker_error",
          error_message: "Worker failed",
        });
        jest.advanceTimersByTime(60_000);
        await Promise.resolve();
        expect(fetch.mock.calls).toHaveLength(writes.length);
      } else {
        expect(writes.map((write) => write.status)).toEqual(
          output
            ? ["starting", "starting", undefined, "running", "completed"]
            : ["starting", "starting", undefined, "failed"],
        );
      }
    } finally {
      if (heartbeat) jest.useRealTimers();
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
