import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { __testSetBackend, getBackend } from "@/backend";
import type { apiFetch } from "@/backend/api/request";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { LocalBackend } from "@/backend/local/local-backend";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  clearRuntimeModelCatalogFixture,
  installRuntimeModelCatalogFixture,
} from "@/test-utils/runtime-model-catalog";
import {
  clearCapturedToolExecutionContexts,
  getExecutionContextById,
} from "@/tools/manager";
import { prepareToolExecutionContextForResolvedTarget } from "@/tools/toolset";
import {
  __resetWorkflowExecutionsForTests,
  listWorkflowExecutions,
} from "@/tools/workflow/execution-registry";
import { WORKFLOW_ALLOWED_MODELS_ENV } from "@/tools/workflow/model-allowlist";
import type { SubagentSpawner } from "@/tools/workflow/types";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "./process_manager";
import { task_stop } from "./task-stop";
import {
  __setWorkflowSpawnerFactoryForTests,
  __setWorkflowStartupTimeoutForTests,
  createSdkSpawnerHandle,
  workflow,
} from "./workflow";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for workflow state");
    }
    await Bun.sleep(10);
  }
}

const SCRIPT = `export const meta = {
  name: 'simple-demo',
  description: 'Quick demo workflow with parallel agents',
  phases: [{ title: 'Find' }],
}
phase('Find')
log('starting')
const results = await parallel([() => agent('a'), () => agent('b')])
return { count: results.filter(Boolean).length }`;

describe("Workflow tool toolsets", () => {
  test("explicit allowlists can exclude it", async () => {
    try {
      const normal = await prepareToolExecutionContextForResolvedTarget({
        toolsetPreference: "letta",
      });
      expect(
        normal.preparedToolContext.clientTools.some(
          (tool) => tool.name === "Workflow",
        ),
      ).toBe(true);
      const restricted = await prepareToolExecutionContextForResolvedTarget({
        toolsetPreference: "letta",
        clientToolAllowlist: ["Read"],
      });
      expect(restricted.preparedToolContext.loadedToolNames).toEqual(["Read"]);
      expect(
        getExecutionContextById(restricted.preparedToolContext.contextId)
          ?.runtimeContext.clientToolNames,
      ).toEqual(["Read"]);
    } finally {
      clearCapturedToolExecutionContexts();
    }
  });
});

describe("Workflow tool (background launch)", () => {
  let scratchpad: string;
  let previousScratchpad: string | undefined;
  let previousHome: string | undefined;
  let queuedMessages: QueuedMessage[];
  let releaseAgents: (() => void) | null;
  let cleanupCalls: number;
  let cleanups: Promise<void>[];

  function installSpawner(spawner: SubagentSpawner) {
    __setWorkflowSpawnerFactoryForTests(async () => {
      const cleanup = Promise.withResolvers<void>();
      cleanups.push(cleanup.promise);
      return {
        spawner,
        cleanup: async () => {
          cleanupCalls += 1;
          cleanup.resolve();
        },
      };
    });
  }

  function gatedSpawner(onStart?: () => void): SubagentSpawner {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    releaseAgents = release;
    return async (request, signal) => {
      onStart?.();
      await Promise.race([
        gate,
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        ),
      ]);
      if (signal.aborted) {
        return { value: null, failed: true, error: "aborted" };
      }
      return {
        value: `echo:${request.prompt}`,
        failed: false,
        durationMs: 5,
        totalTokens: 12_000,
      };
    };
  }

  function taskIdOf(toolReturn: string): string {
    return /Task ID: (workflow_\d+)/.exec(toolReturn)?.[1] as string;
  }

  beforeEach(() => {
    previousScratchpad = process.env.LETTA_SCRATCHPAD;
    previousHome = process.env.HOME;
    scratchpad = mkdtempSync(join(tmpdir(), "workflow-tool-test-"));
    process.env.LETTA_SCRATCHPAD = scratchpad;
    process.env.HOME = scratchpad;
    queuedMessages = [];
    releaseAgents = null;
    cleanupCalls = 0;
    cleanups = [];
    clearPendingMessages();
    setMessageQueueAdder((message) => queuedMessages.push(message));
  });

  afterEach(async () => {
    releaseAgents?.();
    for (const processState of backgroundProcesses.values()) {
      if (processState.status !== "running") continue;
      processState.completionNotificationSuppressed = true;
      try {
        processState.process.kill("SIGKILL");
      } catch {}
    }
    await Promise.all(cleanups);
    for (const id of backgroundProcesses.keys())
      clearBackgroundProcessCleanup(id);
    backgroundProcesses.clear();
    __resetWorkflowExecutionsForTests();
    __setWorkflowSpawnerFactoryForTests(null);
    __setWorkflowStartupTimeoutForTests(null);
    setMessageQueueAdder(null);
    clearPendingMessages();
    if (previousScratchpad === undefined) {
      delete process.env.LETTA_SCRATCHPAD;
    } else {
      process.env.LETTA_SCRATCHPAD = previousScratchpad;
    }
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(scratchpad, { recursive: true, force: true });
  });

  test("background handle wires its TaskStop controller into script tool calls", async () => {
    const handle = await createSdkSpawnerHandle({
      model: "openai/gpt-4.1-mini",
      parentScope: { agentId: "agent-parent", conversationId: "conv-child" },
    });
    try {
      expect(handle.backgroundStopController).toBeDefined();
      handle.backgroundStopController?.abort(
        new Error("Workflow stopped via TaskStop"),
      );
      await expect(handle.callTool?.("mcp__server__tool", {})).rejects.toThrow(
        "Workflow stopped via TaskStop",
      );
    } finally {
      await handle.cleanup();
    }
  });

  function setupLocalWorker() {
    const originalBackend = getBackend();
    const originalMode = resolveBackendMode();
    const backend = new LocalBackend({
      storageDir: join(scratchpad, "backend"),
      memfsEnabled: false,
    });
    setConfiguredBackendMode("local");
    __testSetBackend(backend);
    const query = spyOn(LettaAgentClient.prototype, "query").mockImplementation(
      () =>
        Object.assign(
          (async function* () {
            yield {
              type: "result",
              success: true,
              result: "done",
              durationMs: 0,
              conversationId: "local-conv-worker",
            } as const;
          })(),
          {
            conversationId: "local-conv-worker",
            agentId: null,
            close() {},
            async interrupt() {},
          },
        ),
    );
    return {
      backend,
      query,
      restore() {
        query.mockRestore();
        setConfiguredBackendMode(originalMode);
        __testSetBackend(originalBackend);
      },
    };
  }

  test("a worker-only allowlist checks explicit workflow defaults and every effective agent model", async () => {
    const { backend, query, restore } = setupLocalWorker();
    const previous = process.env[WORKFLOW_ALLOWED_MODELS_ENV];
    const orchestrator = "openai/gpt-4.1-mini";
    const worker = "llama-cpp/worker";
    process.env[WORKFLOW_ALLOWED_MODELS_ENV] = worker;
    try {
      const parent = await backend.createAgent({ model: orchestrator });
      const conversation = await backend.createConversation({
        agent_id: parent.id,
      });
      const args = {
        wait: true,
        parentScope: { agentId: parent.id, conversationId: conversation.id },
      };
      const denied = `Worker model "${orchestrator}" is not allowed`;
      await expect(
        createSdkSpawnerHandle({ ...args, model: orchestrator }),
      ).rejects.toThrow(denied);
      const handle = await createSdkSpawnerHandle(args);
      try {
        const spawn = (model?: string) =>
          handle.spawner(
            { prompt: "work", callIndex: 0, options: { model } },
            new AbortController().signal,
          );
        expect((await spawn(worker)).value).toBe("done");
        await expect(spawn()).rejects.toThrow(denied);
        await expect(spawn(orchestrator)).rejects.toThrow(denied);
        expect(query.mock.calls.map(([call]) => call.options.model)).toEqual([
          worker,
        ]);
      } finally {
        await handle.cleanup();
      }
    } finally {
      if (previous === undefined)
        delete process.env[WORKFLOW_ALLOWED_MODELS_ENV];
      else process.env[WORKFLOW_ALLOWED_MODELS_ENV] = previous;
      restore();
    }
  });

  test("lets the server inherit the parent model when the parent has none", async () => {
    const originalMode = resolveBackendMode();
    setConfiguredBackendMode("api");
    const backend = getBackend();
    const agent = spyOn(backend, "retrieveAgent").mockResolvedValue({
      id: "agent-parent",
      model: null,
    } as never);
    const conversation = spyOn(
      backend,
      "retrieveConversation",
    ).mockResolvedValue({ id: "conv-parent", model: null } as never);
    const query = spyOn(LettaAgentClient.prototype, "query").mockImplementation(
      () =>
        Object.assign(
          (async function* () {
            yield {
              type: "result",
              success: true,
              result: "done",
              durationMs: 0,
              conversationId: "conv-worker",
            } as const;
          })(),
          {
            conversationId: "conv-worker",
            agentId: null,
            close() {},
            async interrupt() {},
          },
        ),
    );
    const parentScope = {
      agentId: "agent-parent",
      conversationId: "conv-parent",
    };
    try {
      const handle = await createSdkSpawnerHandle({ wait: true, parentScope });
      try {
        await handle.spawner(
          { prompt: "work", callIndex: 0, options: {} },
          new AbortController().signal,
        );
      } finally {
        await handle.cleanup();
      }
      expect(query.mock.calls[0]?.[0].options).toMatchObject({
        model: "inherit",
        parentAgentId: "agent-parent",
      });
      agent.mockRejectedValue(new Error("unavailable"));
      await expect(
        createSdkSpawnerHandle({ wait: true, parentScope }),
      ).rejects.toThrow("Could not resolve the invoking conversation's model");
    } finally {
      query.mockRestore();
      conversation.mockRestore();
      agent.mockRestore();
      setConfiguredBackendMode(originalMode);
    }
  });

  test("passes limits from an unpinned parent conversation and falls back only to the same model", async () => {
    const { backend, query, restore } = setupLocalWorker();
    try {
      installRuntimeModelCatalogFixture();
      const parent = await backend.createAgent({
        model: "openai/gpt-5.6-luna",
        max_tokens: 6_001,
      });
      const conversation = await backend.createConversation({
        agent_id: parent.id,
        context_window_limit: 61_000,
      });
      const differentModel = await backend.createConversation({
        agent_id: parent.id,
        model: "example/custom-worker",
        context_window_limit: 62_000,
      });
      for (const [source, preset] of [
        [conversation],
        [differentModel],
        [conversation, "opus-4.8-1m"],
      ] as const) {
        const handle = await createSdkSpawnerHandle({
          wait: true,
          model: preset,
          parentScope: { agentId: parent.id, conversationId: source.id },
        });
        try {
          await handle.spawner(
            {
              prompt: "work",
              callIndex: 0,
              options: preset
                ? {}
                : { model: source.model ?? parent.model ?? undefined },
            },
            new AbortController().signal,
          );
        } finally {
          await handle.cleanup();
        }
      }
      expect(query.mock.calls[0]?.[0].options).toMatchObject({
        model: parent.model,
        contextWindowLimit: 61_000,
        modelSettings: { max_tokens: 6_001 },
      });
      expect(query.mock.calls[1]?.[0].options).toMatchObject({
        model: differentModel.model,
        contextWindowLimit: 62_000,
      });
      expect(
        query.mock.calls[1]?.[0].options.modelSettings?.max_tokens,
      ).toBeUndefined();
      expect(query.mock.calls[2]?.[0].options).toMatchObject({
        model: "anthropic/claude-opus-4-8",
        contextWindowLimit: 950_000,
        modelSettings: {
          max_output_tokens: 128_000,
          max_tokens: 128_000,
          reasoning_effort: "high",
        },
      });
    } finally {
      clearRuntimeModelCatalogFixture();
      restore();
    }
  });

  describe("parent prompt cache", () => {
    const parentScope = {
      agentId: "agent-parent",
      conversationId: "conv-parent",
    };
    function createClock() {
      let timer: { run: () => void | Promise<void>; delay: number } | undefined;
      return {
        request: mock<typeof apiFetch>(async () =>
          Response.json({ warmed: true }),
        ),
        schedule(run: () => void | Promise<void>, delay: number) {
          expect(timer).toBeUndefined();
          const scheduled = { run, delay };
          timer = scheduled;
          return () => {
            if (timer === scheduled) timer = undefined;
          };
        },
        pending: () => timer?.delay,
        fire(delay: number) {
          expect(timer?.delay).toBe(delay);
          const current = timer;
          timer = undefined;
          return current?.run();
        },
      };
    }

    let clock: ReturnType<typeof createClock>;
    let started: PromiseWithResolvers<void>;
    let previousMode: ReturnType<typeof resolveBackendMode>;

    beforeEach(() => {
      previousMode = resolveBackendMode();
      setConfiguredBackendMode("api");
      clock = createClock();
      started = Promise.withResolvers<void>();
      installSpawner(gatedSpawner(started.resolve));
    });

    afterEach(() => {
      setConfiguredBackendMode(previousMode);
    });

    function launch() {
      return workflow({ script: SCRIPT, parentScope, wait: false }, clock);
    }

    async function complete() {
      releaseAgents?.();
      await Promise.all(cleanups);
      expect(clock.pending()).toBeUndefined();
    }

    test("background runs follow bounded server delays until completion", async () => {
      clock.request
        .mockResolvedValueOnce(
          Response.json({ warmed: true, next_warm_after_ms: 1 }),
        )
        .mockResolvedValueOnce(
          Response.json({ warmed: false, next_warm_after_ms: 90_000 }),
        )
        .mockResolvedValueOnce(
          Response.json({ warmed: true, next_warm_after_ms: 4_000_000 }),
        );
      await runWithRuntimeContext({ actingUserId: "user-a" }, launch);
      expect(clock.request).not.toHaveBeenCalled();
      for (const delay of [240_000, 30_000, 90_000, 3_300_000, 240_000]) {
        await clock.fire(delay);
      }
      expect(clock.request.mock.calls[0]).toMatchObject([
        "/v1/conversations/conv-parent/warm-cache",
        { method: "POST", body: {}, actingUserId: "user-a" },
      ]);
      expect(clock.pending()).toBe(240_000);
      await complete();
    });

    test.each([
      [401, ""],
      [403, ""],
      [404, ""],
      [405, ""],
      [400, "unsupported_provider"],
      [400, "unsupported_thinking"],
      [400, "disabled"],
    ] as const)(
      "stops on %i %s without stopping workers",
      async (status, code) => {
        clock.request.mockResolvedValueOnce(
          Response.json({ detail: { code } }, { status }),
        );
        await launch();
        await clock.fire(240_000);
        expect(clock.pending()).toBeUndefined();
        expect(cleanupCalls).toBe(0);
        await complete();
        expect(queuedMessages[0]?.text).toContain("<status>completed</status>");
      },
    );

    test("retries busy, network and server failures on the next interval", async () => {
      clock.request
        .mockResolvedValueOnce(new Response(null, { status: 409 }))
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(
          Response.json({ detail: "busy" }, { status: 400 }),
        );
      await launch();
      for (let count = 1; count <= 5; count++) {
        await clock.fire(240_000);
        expect(clock.request).toHaveBeenCalledTimes(count);
      }
      await complete();
    });

    test("times out a stalled request before scheduling the next refresh", async () => {
      clock.request.mockImplementationOnce(
        (_, options) =>
          new Promise<Response>((_, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("timeout")),
              { once: true },
            );
          }),
      );
      await launch();
      const warming = clock.fire(240_000);
      await clock.fire(30_000);
      await warming;
      expect(clock.pending()).toBe(240_000);
      expect(clock.request).toHaveBeenCalledTimes(1);
      await complete();
    });

    test("TaskStop cancels an in-flight request and ignores its late response", async () => {
      const pending = Promise.withResolvers<Response>();
      clock.request.mockReturnValueOnce(pending.promise);
      const result = await launch();
      const warming = clock.fire(240_000);
      try {
        const stopped = await task_stop({
          task_id: taskIdOf(result.toolReturn),
        });
        expect(stopped.killed).toBe(true);
        expect(clock.request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        expect(clock.pending()).toBeUndefined();
      } finally {
        pending.resolve(Response.json({ warmed: true }));
        await warming;
      }
      await complete();
    });

    test.each(["complete", "fail", "abort"])(
      "cleans up a waiting workflow on %s",
      async (outcome) => {
        const controller = new AbortController();
        const result = runWithRuntimeContext(
          { conversationId: "conv-parent" },
          () =>
            workflow(
              {
                script: `export const meta = { name: "wait", description: "Wait for a worker" }
await agent("work")
if (args.fail) throw new Error("Script failed")`,
                args: { fail: outcome === "fail" },
                wait: true,
                signal: controller.signal,
              },
              clock,
            ),
        );
        await started.promise;
        await clock.fire(240_000);
        expect(clock.pending()).toBe(240_000);
        if (outcome === "abort") controller.abort();
        else releaseAgents?.();
        expect((await result).status).toBe(
          outcome === "complete" ? "success" : "error",
        );
        expect(clock.pending()).toBeUndefined();
      },
    );

    test("skips missing, default and non-server conversations", async () => {
      for (const conversationId of [
        null,
        "default",
        "local-conv-parent",
        "conv-",
      ]) {
        const result = await runWithRuntimeContext({ conversationId }, () =>
          workflow({ script: SCRIPT }, clock),
        );
        expect(result.status).toBe("success");
        expect(clock.pending()).toBeUndefined();
      }
      await complete();
    });
  });

  test("retains launch-time acting user through delayed completion", async () => {
    installSpawner(gatedSpawner());
    const result = await runWithRuntimeContext(
      { actingUserId: "cloud-user-a" },
      () =>
        workflow({
          script: SCRIPT,
          parentScope: {
            agentId: "agent-parent",
            conversationId: "conv-parent",
          },
        }),
    );
    const taskId = taskIdOf(result.toolReturn);
    expect(backgroundProcesses.get(taskId)?.runtimeScope).toMatchObject({
      actingUserId: "cloud-user-a",
    });
    runWithRuntimeContext({ actingUserId: "cloud-user-b" }, () =>
      releaseAgents?.(),
    );
    await Promise.all(cleanups);
    expect(queuedMessages).toHaveLength(1);
    expect(queuedMessages[0]).toMatchObject({
      actingUserId: "cloud-user-a",
      agentId: "agent-parent",
      conversationId: "conv-parent",
    });
  });

  test("rejects an invalid script or concurrency before launching anything", async () => {
    let factories = 0;
    __setWorkflowSpawnerFactoryForTests(async () => {
      factories++;
      return { spawner: gatedSpawner(), cleanup: async () => {} };
    });
    const invalid = await workflow({ script: "return 1" });
    expect(invalid.status).toBe("error");
    expect(invalid.toolReturn).toContain("export const meta");
    for (const maxConcurrent of [0, 1.5]) {
      expect((await workflow({ script: SCRIPT, maxConcurrent })).status).toBe(
        "error",
      );
    }
    expect((await workflow({})).status).toBe("error");
    expect(factories).toBe(0);
    expect(backgroundProcesses.size).toBe(0);
  });

  test.each(["timeout", "cancel"])(
    "a %s during startup disposes its eventual handle without launching workers",
    async (reason) => {
      let resolveStartup!: (handle: {
        spawner: SubagentSpawner;
        cleanup(): Promise<void>;
      }) => void;
      let spawned = 0;
      const controller = new AbortController();
      __setWorkflowStartupTimeoutForTests(40);
      __setWorkflowSpawnerFactoryForTests(
        () =>
          new Promise((resolve) => {
            resolveStartup = resolve;
          }),
      );
      const pending = workflow({ script: SCRIPT, signal: controller.signal });
      await waitFor(() => typeof resolveStartup === "function");
      if (reason === "cancel") controller.abort();
      const result = await pending;
      expect(result.status).toBe("error");
      expect(result.toolReturn).toContain(
        reason === "cancel" ? "cancelled by caller" : "timed out after 40ms",
      );
      resolveStartup({
        spawner: async () => {
          spawned++;
          return { value: null, failed: false };
        },
        cleanup: async () => {
          cleanupCalls++;
          throw new Error("dispose failed");
        },
      });
      await waitFor(() => cleanupCalls === 1);
      expect(spawned).toBe(0);
      expect(backgroundProcesses.size).toBe(0);
      expect(listWorkflowExecutions()).toHaveLength(0);
      expect(existsSync(join(scratchpad, ".letta", "workflows"))).toBe(false);
      expect(queuedMessages).toHaveLength(0);
    },
  );

  test("abort after factory fulfillment but before launch does not register a run", async () => {
    const controller = new AbortController();
    let cleanupCallsForHandle = 0;
    let spawned = 0;
    __setWorkflowSpawnerFactoryForTests(() => {
      const handle = {
        spawner: async () => {
          spawned++;
          return { value: null, failed: false };
        },
        cleanup: async () => {
          cleanupCallsForHandle++;
        },
      };
      queueMicrotask(() =>
        queueMicrotask(() => queueMicrotask(() => controller.abort())),
      );
      return Promise.resolve(handle);
    });
    const result = await workflow({
      script: SCRIPT,
      signal: controller.signal,
    });
    expect(controller.signal.aborted).toBe(true);
    expect(result.status).toBe("error");
    await waitFor(() => cleanupCallsForHandle === 1);
    expect(spawned).toBe(0);
    expect(backgroundProcesses.size).toBe(0);
    expect(listWorkflowExecutions()).toHaveLength(0);
    expect(existsSync(join(scratchpad, ".letta", "workflows"))).toBe(false);
  });

  test("wait: true aborts the run when the tool call is interrupted", async () => {
    const started = Promise.withResolvers<void>();
    installSpawner(gatedSpawner(started.resolve));
    const controller = new AbortController();
    const pending = workflow({
      script: SCRIPT,
      wait: true,
      signal: controller.signal,
    });
    await started.promise;
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("error");
    expect(cleanupCalls).toBe(1);
    expect(queuedMessages).toHaveLength(0);
  });

  test("persists the full final result while bounding the completion notification", async () => {
    installSpawner(gatedSpawner());
    const value = `${"x".repeat(40000)}END-OF-RESULT`;
    const launched = await workflow({
      script: `export const meta = {name: 'large-result', description: 'large result'}\nreturn args`,
      args: value,
    });
    const taskId = taskIdOf(launched.toolReturn);
    await Promise.all(cleanups);
    const outputFile = backgroundProcesses.get(taskId)?.outputFile as string;
    expect(readFileSync(outputFile, "utf8")).toContain(value);
    expect(queuedMessages[0]?.text).toContain("Workflow result truncated");
    expect(queuedMessages[0]?.text).not.toContain("END-OF-RESULT");
    expect(queuedMessages[0]?.text.length).toBeLessThan(32000);
  });

  test("survives script return values JSON cannot encode", async () => {
    installSpawner(async () => ({ value: "x", failed: false }));
    const result = await workflow({
      script: `export const meta = { name: 'big', description: 'returns a bigint' }
const self = { n: 10n }
self.me = self
return self`,
    });
    expect(result.status).toBe("success");
    await Promise.all(cleanups);
    expect(queuedMessages).toHaveLength(1);
    expect(queuedMessages[0]?.text).toContain("<status>completed</status>");
    expect(queuedMessages[0]?.text).toContain("[object Object]");
  });

  test("rejects wait: false when no notification queue is connected while allowing inline wait", async () => {
    installSpawner(async (request) => ({
      value: `done:${request.prompt}`,
      failed: false,
      durationMs: 1,
    }));

    setMessageQueueAdder(null);
    const rejected = await workflow({ script: SCRIPT, wait: false });
    expect(rejected.status).toBe("error");
    expect(rejected.toolReturn).toContain("wait: true");
    expect(cleanups).toHaveLength(0);
    expect(backgroundProcesses.size).toBe(0);

    const omittedWait = await workflow({ script: SCRIPT });
    expect(omittedWait.status).toBe("success");
    expect(omittedWait.toolReturn).toContain('"count": 2');
    expect(omittedWait.toolReturn).not.toContain("Task ID");
    expect(backgroundProcesses.size).toBe(0);

    const explicitWait = await workflow({ script: SCRIPT, wait: true });
    expect(explicitWait.status).toBe("success");
    expect(explicitWait.toolReturn).toContain('"count": 2');
    expect(explicitWait.toolReturn).not.toContain("Task ID");
    expect(backgroundProcesses.size).toBe(0);

    setMessageQueueAdder((message) => queuedMessages.push(message));
    const background = await workflow({ script: SCRIPT, wait: false });
    expect(background.status).toBe("success");
    expect(background.toolReturn).toContain("Task ID");
    await Promise.all(cleanups);
    expect(queuedMessages).toHaveLength(1);
  });
});
