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
import { trackExternalFollowupCompletion } from "./external-coding-agent-task";
import { backgroundTasks } from "./process_manager";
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
  {
    output: false,
    harness: "claude-code",
    launchTool: undefined,
    heartbeat: true,
    legacy: true,
  },
])(
  "serializes startup and terminal status across session discovery (%j)",
  async ({ output, harness, launchTool, heartbeat, legacy }) => {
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
          if (legacy && payload.device_id)
            return Response.json({}, { status: 400 });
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
      expect(JSON.parse(String(post?.body)).device_id).toBe(
        heartbeat ? "worker" : undefined,
      );
      expect(JSON.parse(String(post?.body)).launch_tool).toBe(launchTool);
      const writes = fetch.mock.calls.map(([, init]) =>
        JSON.parse(String(init?.body)),
      );
      if (heartbeat) {
        if (legacy) {
          expect(writes[1].device_id).toBeUndefined();
          expect(writes[1].parent_conversation_id).toBe(scope.conversationId);
        }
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

test("caller-owned remote Codex resume heartbeats until terminal settlement", async () => {
  await settingsManager.initialize();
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
  const agentId = "codex_00000000-0000-4000-8000-000000000001@sandbox-worker";
  const writes: Array<Record<string, unknown>> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        _url: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        if (init?.method === "PATCH") {
          writes.push(JSON.parse(String(init.body)));
          return Response.json({});
        }
        return Response.json([
          {
            subagent_id: "persisted-worker",
            worker_session_id: agentId,
            run_id: "previous-run",
          },
        ]);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const result = { agentId, success: true, report: "done" };
  const turn = Promise.withResolvers<typeof result>();
  const firstOutput = Promise.withResolvers<void>();
  const intervals = spyOn(globalThis, "setInterval");
  const clearedIntervals = spyOn(globalThis, "clearInterval");
  const { taskId, subagentId } = trackExternalFollowupCompletion({
    type: "codex",
    agentId,
    message: "continue",
    parentScope: { agentId: "parent", conversationId: "conv-parent" },
    completion: turn.promise,
    firstModelOutput: firstOutput.promise,
    interrupt: async () => {},
    captureReservation: { capture: async () => {} },
    publishResult: false,
    emitCompletionNotification: false,
    claimsParentRuntime: false,
  });
  const task = backgroundTasks.get(taskId);
  try {
    firstOutput.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes).toEqual([
      expect.objectContaining({
        status: "starting",
        run_start: true,
        expected_run_id: "previous-run",
      }),
      expect.objectContaining({ status: "running" }),
    ]);
    const runId = writes[0]?.run_id;
    expect(runId).toEqual(expect.any(String));
    const heartbeatIndex = intervals.mock.calls.findIndex(
      ([, delay]) => delay === 60_000,
    );
    const heartbeat = intervals.mock.calls[heartbeatIndex]?.[0];
    if (!heartbeat) throw new Error("Expected a 60-second heartbeat interval");
    const interval = intervals.mock.results[heartbeatIndex]?.value;
    heartbeat();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes.slice(2)).toEqual([{ status: "running", run_id: runId }]);

    turn.resolve(result);
    await task?.completion;
    expect(writes.at(-1)).toMatchObject({ status: "completed", run_id: runId });
    expect(clearedIntervals).toHaveBeenCalledWith(interval);
  } finally {
    turn.resolve(result);
    await task?.completion;
    clearedIntervals.mockRestore();
    intervals.mockRestore();
    backgroundTasks.delete(taskId);
    clearSubagentsByIds([subagentId]);
    fetch.mockRestore();
    credentials.mockRestore();
    if (previousUrl === undefined) delete process.env.LETTA_BASE_URL;
    else process.env.LETTA_BASE_URL = previousUrl;
    if (previousLocal === undefined)
      delete process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
    else process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL = previousLocal;
  }
});
