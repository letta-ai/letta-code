import { afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { settingsManager } from "@/settings-manager";
import {
  __resetCodexSessionsForTests,
  CODEX_NOT_SIGNED_IN_ERROR,
  sendCodexMessage,
  startCodexTurn,
} from "./codex-app-server";
import { CodexAppServerClient } from "./codex-app-server-client";
import { CODEX_CAPACITY_ERROR } from "./codex-app-server-payloads";
import { spawnCodexTransport } from "./codex-app-server-transport";
import { FakeCodexTransport } from "./codex-test-transport";

beforeAll(() => settingsManager.initialize());
afterEach(() => __resetCodexSessionsForTests());

function pauseReply(fake: FakeCodexTransport, method: string) {
  const waiting = Promise.withResolvers<void>();
  fake.stdin.prependListener("data", (line: string) => {
    if (JSON.parse(line).method !== method) return;
    fake.stdout.pause();
    waiting.resolve();
  });
  return waiting.promise;
}

describe("Codex app-server lifecycle", () => {
  test.skipIf(process.platform === "win32")(
    "passes config before app-server and uses the default stdio transport",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "app-server-"));
      try {
        await writeFile(
          join(cwd, "codex"),
          '#!/bin/sh\nprintf "%s\\n" "$@"\n',
          {
            mode: 0o755,
          },
        );
        const transport = await spawnCodexTransport({
          cwd,
          env: { PATH: cwd },
          configArgs: ["-c", 'model="test"'],
        });
        expect(await text(transport.stdout)).toBe(
          '-c\nmodel="test"\napp-server\n',
        );
        expect(await transport.exited).toMatchObject({ code: 0 });
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  test("starts a native thread and turn, then resolves completion", async () => {
    const fake = new FakeCodexTransport();
    let started: string | undefined;
    let admitted: string | undefined;
    const handle = await startCodexTurn(
      {
        prompt: "Implement it",
        parentAgentId: "parent",
        cwd: "/repo",
        beforeStart: async (threadId) => {
          admitted = threadId;
          expect(fake.requests.map((request) => request.method)).not.toContain(
            "turn/start",
          );
        },
        onStarted: (threadId) => {
          started = threadId;
        },
      },
      { createTransport: () => fake.transport() },
    );
    expect(handle.threadId).toBe("thread-1");
    expect(admitted).toBe("thread-1");
    expect(started).toBe("thread-1");
    expect(
      fake.requests.find(({ method }) => method === "thread/start")?.params,
    ).toMatchObject({
      config: { "features.concurrent_reasoning_summaries": true },
    });
    expect(
      fake.requests.find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Implement it\n\n<system-reminder>Session ID: thread-1</system-reminder>",
        },
      ],
    });
    fake.complete("finished");
    const result = await handle.completion;
    expect(result.totalTokens).toBeUndefined();
    expect(result).toMatchObject({
      agentId: "codex_thread-1",
      runtimeSessionId: "thread-1",
      report: "finished",
      success: true,
    });
  });

  test("skips spawning an already cancelled session", async () => {
    const fake = new FakeCodexTransport();
    await expect(
      startCodexTurn(
        {
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          signal: AbortSignal.abort(new Error("cancelled")),
        },
        { createTransport: () => fake.transport() },
      ),
    ).rejects.toThrow("cancelled");
    expect(fake.requests).toHaveLength(0);
  });

  test.each(["initialize", "thread/start", "turn/start"])(
    "aborting an unanswered %s immediately kills the transport",
    async (method) => {
      const controller = new AbortController();
      const fake = new FakeCodexTransport();
      const waiting = pauseReply(fake, method);
      const lifecycle = new SubagentLifecycle({
        taskId: "task-1",
        description: "Work",
      });
      let started = false;
      const result = startCodexTurn(
        {
          lifecycle,
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          signal: controller.signal,
          onStarted: () => {
            started = true;
          },
        },
        { createTransport: () => fake.transport() },
      ).catch((error: unknown) => error);
      await waiting;
      controller.abort(new Error("launch timed out"));
      expect(fake.killed).toBe(true);
      expect(await result).toEqual(controller.signal.reason);
      expect(lifecycle.outcome).toMatchObject({
        status: "stopped",
        error: "launch timed out",
      });
      expect(started).toBe(false);
      expect(fake.requests.at(-1)?.method).toBe(method);
    },
  );

  function resume(
    fake: FakeCodexTransport,
    signal?: AbortSignal,
    onStarted?: () => void,
  ) {
    return sendCodexMessage(
      {
        threadId: "thread-1",
        prompt: "Continue",
        parentAgentId: "parent",
        cwd: "/repo",
        signal,
        onStarted,
      },
      { createTransport: () => fake.transport() },
    );
  }

  test("reads the current reasoning summary preference for each resumed turn", async () => {
    const fake = new FakeCodexTransport();
    for (const summary of ["none", "concise", "auto"]) {
      fake.configRead =
        summary === "auto"
          ? null
          : { config: { model_reasoning_summary: summary } };
      const receipt = await resume(fake);
      expect(
        fake.requests.findLast((r) => r.method === "config/read")?.params,
      ).toEqual({
        cwd: "/repo",
        includeLayers: false,
      });
      expect(
        fake.requests.findLast((r) => r.method === "turn/start")?.params,
      ).toMatchObject({ summary });
      fake.complete();
      expect((await receipt.completion)?.success).toBe(true);
    }
  });

  test.each(["continue", "cancel"])(
    "cancelling the first resume lets the second caller %s independently",
    async (action) => {
      const fake = new FakeCodexTransport();
      const waiting = pauseReply(fake, "thread/resume");
      const first = new AbortController();
      const second = new AbortController();
      const cancelled = resume(fake, first.signal);
      await waiting;
      const remaining = resume(
        fake,
        action === "cancel" ? second.signal : undefined,
      );
      first.abort(new Error("first cancelled"));
      await expect(cancelled).rejects.toBe(first.signal.reason);
      expect(fake.killed).toBe(false);
      if (action === "cancel") {
        second.abort(new Error("second cancelled"));
        expect(fake.killed).toBe(true);
        await expect(remaining).rejects.toBe(second.signal.reason);
      } else {
        fake.stdout.resume();
        const receipt = await remaining;
        expect(receipt.mode).toBe("new_turn");
        fake.complete();
        expect((await receipt.completion)?.success).toBe(true);
      }
      expect(
        fake.requests.filter(({ method }) => method === "thread/resume"),
      ).toHaveLength(1);
    },
  );

  test("aborting an unanswered resumed turn/start kills the transport", async () => {
    const fake = new FakeCodexTransport();
    const waiting = pauseReply(fake, "turn/start");
    const controller = new AbortController();
    const result = resume(fake, controller.signal);
    await waiting;
    controller.abort(new Error("resume cancelled"));
    expect(fake.killed).toBe(true);
    await expect(result).rejects.toBe(controller.signal.reason);
  });

  test("a waiting message resumes on a fresh transport after turn/start is cancelled", async () => {
    const first = new FakeCodexTransport();
    const replacement = new FakeCodexTransport();
    const waiting = pauseReply(first, "turn/start");
    const controller = new AbortController();
    const cancelled = resume(first, controller.signal);
    await waiting;
    const remaining = resume(replacement);
    await Promise.resolve();
    expect(replacement.requests).toHaveLength(0);

    controller.abort(new Error("first cancelled"));
    await expect(cancelled).rejects.toBe(controller.signal.reason);
    expect(first.killed).toBe(true);
    const receipt = await remaining;
    expect(receipt.mode).toBe("new_turn");
    expect(
      replacement.requests.find(({ method }) => method === "thread/resume")
        ?.params,
    ).toMatchObject({ threadId: "thread-1" });
    replacement.complete("second done");
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "second done",
    });
  });

  test("cancelling as a resumed turn starts interrupts it once", async () => {
    const fake = new FakeCodexTransport();
    const controller = new AbortController();
    const result = resume(fake, controller.signal, () =>
      controller.abort(new Error("cancelled after start")),
    );
    await expect(result).rejects.toThrow("cancelled after start");
    expect(fake.killed).toBe(false);
    expect(
      fake.requests.filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);
  });

  test.each([true, false])(
    "probes while MCP discovery is pending and applies servers only to the worker (trace accepted: %p)",
    async (accepted) => {
      const probe = new FakeCodexTransport();
      const worker = new FakeCodexTransport();
      const probed = Promise.withResolvers<void>();
      const discovered = Promise.withResolvers<void>();
      const launches: string[][] = [];
      const turn = startCodexTurn(
        {
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          traceContext: {
            parent_agent_id: "parent",
            parent_conversation_id: "conversation",
            task_id: "task",
          },
        },
        {
          env: { CODEX_HOME: "/repo/.codex" },
          discoverMcpServers: async () => {
            await discovered.promise;
            return {
              browser: null,
              cloud: {
                name: "example",
                command: "letta",
                args: ["mcp", "serve"],
                transport: "stdio",
              },
            };
          },
          createTransport: ({ configArgs }) => {
            launches.push(configArgs ?? []);
            return launches.length === 1
              ? probe.transport()
              : worker.transport();
          },
          createTrace: async () => {
            probed.resolve();
            if (!accepted) return undefined;
            return {
              url: "http://localhost:1234",
              baseUrl: "https://example.com",
              setSessionId: () => {},
              close: async () => {},
            };
          },
        },
      );
      await probed.promise;
      expect(launches).toEqual([[]]);
      discovered.resolve();
      const handle = await turn;
      expect(probe.killed).toBe(true);
      expect(launches[1]).toContain('mcp_servers.example.args=["mcp","serve"]');
      expect(launches[1]?.includes('model_provider="letta_trace"')).toBe(
        accepted,
      );
      worker.complete();
      expect((await handle.completion).success).toBe(true);
    },
  );

  test("rejects a signed-out account before a pending trace config read", async () => {
    const fake = new FakeCodexTransport();
    fake.configRead = undefined;
    fake.account = { account: null, requiresOpenaiAuth: true };
    await expect(
      startCodexTurn(
        {
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          traceContext: {
            parent_agent_id: "parent",
            parent_conversation_id: "conversation",
            task_id: "task",
          },
        },
        {
          env: {},
          createTransport: () => fake.transport(),
          createTrace: async () => undefined,
        },
      ),
    ).rejects.toThrow(CODEX_NOT_SIGNED_IN_ERROR);
    expect(fake.killed).toBe(true);
    expect(fake.requests.map(({ method }) => method)).not.toContain(
      "thread/start",
    );
  });

  test.each(["proxy", "replacement"])(
    "aborts traced startup during %s initialization",
    async (phase) => {
      const controller = new AbortController();
      const probe = new FakeCodexTransport();
      probe.configRead = undefined;
      const replacement = new FakeCodexTransport();
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      let upstream: string | undefined;
      probe.stdin.on("data", (line: string) => {
        const { method, id } = JSON.parse(line);
        if (method === "initialized") probe.stdout.pause();
        if (method === "config/read") {
          probe.send({ id, result: { config: {} } });
          probe.stdout.resume();
        }
      });
      replacement.onInitialize = () => {
        replacement.stdout.pause();
        ready.resolve();
      };
      const result = startCodexTurn(
        {
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          signal: controller.signal,
          traceContext: {
            parent_agent_id: "parent",
            parent_conversation_id: "conversation",
            task_id: "task",
          },
        },
        {
          env: {},
          createTransport: ({ configArgs }) =>
            configArgs?.length ? replacement.transport() : probe.transport(),
          createTrace: async (_harness, _context, _env, url) => {
            upstream = url;
            if (phase === "proxy") {
              ready.resolve();
              await release.promise;
            }
            return {
              url: "http://localhost:1234",
              baseUrl: "https://example.com",
              setSessionId: () => {},
              close: async () => closed.resolve(),
            };
          },
        },
      ).catch((error: unknown) => error);
      await ready.promise;
      controller.abort(new Error("launch timed out"));
      expect(probe.killed).toBe(true);
      expect(replacement.killed).toBe(phase === "replacement");
      expect(await result).toEqual(controller.signal.reason);
      release.resolve();
      await closed.promise;
      expect(upstream).toBe("https://chatgpt.com/backend-api/codex");
      expect(
        probe.requests.filter(({ method }) => method === "account/read"),
      ).toHaveLength(1);
      expect(replacement.requests.map(({ method }) => method)).toEqual(
        phase === "replacement" ? ["initialize"] : [],
      );
    },
  );

  test("an unanswered thread name cannot block or terminate the turn", async () => {
    const fake = new FakeCodexTransport();
    const controller = new AbortController();
    let started = false;
    jest.useFakeTimers();
    try {
      const handle = await startCodexTurn(
        {
          prompt: "work",
          parentAgentId: "parent",
          cwd: "/repo",
          threadName: "work",
          signal: controller.signal,
          onStarted: () => {
            started = true;
          },
        },
        { createTransport: () => fake.transport() },
      );
      expect(started).toBe(true);
      expect(fake.requests.map(({ method }) => method)).toContain(
        "thread/name/set",
      );
      jest.advanceTimersByTime(30_000);
      expect(fake.killed).toBe(false);
      fake.complete();
      expect(await handle.completion).toMatchObject({ success: true });
      controller.abort();
      expect(fake.killed).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("emits each tool-like item once as a tool call", async () => {
    const fake = new FakeCodexTransport();
    const calls: Array<{ id: string; name: string; args: string }> = [];
    const handle = await startCodexTurn(
      {
        prompt: "Work",
        parentAgentId: "parent",
        cwd: "/repo",
        onToolCall: ({ input: _, ...call }) => calls.push(call),
      },
      { createTransport: () => fake.transport() },
    );
    const command = {
      type: "commandExecution",
      id: "cmd-1",
      command: "bun test",
      status: "inProgress",
    };
    fake.item("item/started", command);
    fake.item("item/completed", { ...command, status: "completed" });
    fake.item("item/started", {
      type: "fileChange",
      id: "patch-1",
      changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: "" }],
      status: "inProgress",
    });
    fake.item("item/started", {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "linear",
      tool: "get_issue",
      arguments: { id: "LET-1" },
      status: "inProgress",
    });
    fake.item("item/started", { type: "webSearch", id: "ws-1", query: "" });
    fake.item("item/completed", {
      type: "webSearch",
      id: "ws-1",
      query: "bun test",
    });
    fake.item("item/started", { type: "reasoning", id: "r-1", summary: [] });
    fake.item("item/started", { type: "agentMessage", id: "m-1", text: "" });
    fake.complete("done");
    await handle.completion;
    expect(calls).toEqual([
      { id: "cmd-1", name: "Bash", args: '{"command":"bun test"}' },
      { id: "patch-1", name: "Edit", args: '{"files":["src/a.ts"]}' },
      { id: "mcp-1", name: "linear/get_issue", args: '{"id":"LET-1"}' },
      { id: "ws-1", name: "WebSearch", args: '{"query":"bun test"}' },
    ]);
  });

  test("replays completion that arrives before turn/start settles", async () => {
    const fake = new FakeCodexTransport();
    fake.completeBeforeTurnStartSettles = true;
    const handle = await startCodexTurn(
      { prompt: "Fast", parentAgentId: "parent", cwd: "/repo" },
      { createTransport: () => fake.transport() },
    );
    expect(await handle.completion).toMatchObject({
      report: "fast completion",
      success: true,
    });
  });

  test("a closed thread fails its live turn even if the server stays open", async () => {
    const fake = new FakeCodexTransport();
    const receipt = await resume(fake);
    fake.send({ method: "thread/closed", params: { threadId: "other" } });
    expect(fake.killed).toBe(false);
    fake.send({ method: "thread/closed", params: { threadId: "thread-1" } });
    expect(fake.killed).toBe(true);
    expect(await receipt.completion).toMatchObject({
      success: false,
      error: "Codex thread closed",
    });
  });

  test("an idle client rechecks sign-in before sending more input", async () => {
    const fake = new FakeCodexTransport();
    const first = await resume(fake);
    fake.complete();
    await first.completion;
    fake.account = { account: null, requiresOpenaiAuth: true };
    await expect(resume(fake)).rejects.toThrow(CODEX_NOT_SIGNED_IN_ERROR);
    expect(fake.killed).toBe(true);
  });

  test("only an idle worker reloads changed MCP configuration", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    let cloud = false;
    const options = {
      threadId: "thread-1",
      prompt: "work",
      parentAgentId: "parent",
      cwd: "/repo",
    };
    const send = () =>
      sendCodexMessage(options, {
        createTransport: () =>
          first.killed ? second.transport() : first.transport(),
        discoverMcpServers: async () => ({
          browser: null,
          cloud: cloud
            ? {
                name: "example",
                transport: "stdio",
                command: "letta",
                args: ["mcp", "serve"],
              }
            : null,
        }),
      });
    const receipt = await send();
    cloud = true;
    expect((await send()).mode).toBe("steered");
    first.complete();
    await receipt.completion;
    const next = await send();
    expect(first.killed).toBe(true);
    expect(
      second.requests.find((r) => r.method === "thread/resume")?.params,
    ).toMatchObject({ config: { mcp_optional_startup_grace_ms: 10000 } });
    second.complete();
    expect((await next.completion)?.success).toBe(true);
  });

  test("recovers unfinished text and ordered summaries without exposing raw reasoning", async () => {
    const fake = new FakeCodexTransport();
    const summaries: string[] = [];
    const texts: string[] = [];
    const handle = await startCodexTurn(
      {
        parentAgentId: "parent",
        cwd: "/repo",
        prompt: "work",
        onText: (text) => texts.push(text),
        onReasoning: (text) => summaries.push(text),
      },
      { createTransport: () => fake.transport() },
    );
    const delta = (
      method: string,
      itemId: string,
      delta: string,
      summaryIndex = 0,
    ) =>
      fake.send({
        method,
        params: { turnId: handle.turnId, itemId, delta, summaryIndex },
      });
    delta("item/reasoning/summaryTextDelta", "r", "second", 1);
    delta("item/agentMessage/delta", "a", "Done");
    delta("item/reasoning/summaryTextDelta", "r", "first");
    delta("item/reasoning/textDelta", "raw", "private");
    fake.item("item/completed", {
      id: "raw",
      type: "reasoning",
      summary: [],
      content: ["private"],
    });
    fake.send({
      method: "turn/completed",
      params: { turn: { id: handle.turnId, status: "completed", items: [] } },
    });
    expect(await handle.completion).toMatchObject({
      report: "Done",
      success: true,
    });
    expect(summaries).toEqual(["first\n\nsecond"]);
    expect(texts).toEqual(["Done"]);
  });

  test("settles a non-retrying error before a later completion frame", async () => {
    const fake = new FakeCodexTransport();
    const handle = await startCodexTurn(
      { prompt: "work", parentAgentId: "parent", cwd: "/repo" },
      { createTransport: () => fake.transport() },
    );
    fake.errorNotification({ message: "turn failed" });
    fake.complete("late completion");
    expect(await handle.completion).toMatchObject({
      success: false,
      error: "turn failed",
    });
  });

  test.each([true, false])(
    "settles at the first terminal event when completion precedes process exit: %s",
    async (completed) => {
      const fake = new FakeCodexTransport();
      const exit = Promise.withResolvers<{ code: number; signal: null }>();
      const handle = await startCodexTurn(
        { prompt: "work", parentAgentId: "parent", cwd: "/repo" },
        {
          createTransport: () => ({
            ...fake.transport(),
            childExit: exit.promise,
          }),
        },
      );
      if (completed) fake.complete("done");
      exit.resolve({ code: 1, signal: null });
      expect(await handle.completion).toMatchObject(
        completed
          ? { success: true, report: "done" }
          : { success: false, error: expect.stringContaining("exit code 1") },
      );
    },
  );

  test("retires the app-server when a control request gets no reply", async () => {
    const fake = new FakeCodexTransport();
    const closed = Promise.withResolvers<Error>();
    const client = new CodexAppServerClient(
      { ...fake.transport(), stdin: new PassThrough() },
      () => {},
      closed.resolve,
    );
    fake.stderr.write("startup warning");
    jest.useFakeTimers();
    try {
      const steer = client
        .request("turn/steer", {})
        .catch((error: unknown) => error);
      const result = client
        .request("turn/start", {})
        .catch((error: unknown) => error);
      jest.advanceTimersByTime(30_000);
      const reason = await closed.promise;
      expect(reason).toEqual(
        new Error("Codex app-server request turn/start timed out"),
      );
      expect(fake.killed).toBe(true);
      expect(await result).toBe(reason);
      expect(await steer).toBe(reason);
      await expect(client.request("thread/read", {})).rejects.toBe(reason);
    } finally {
      jest.useRealTimers();
    }
  });

  test("rejects pending requests when stdout errors and the child does not exit", async () => {
    const stdout = new PassThrough();
    const startedAt = Date.now();
    const pending = startCodexTurn(
      { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
      {
        createTransport: () => ({
          stdin: new PassThrough(),
          stdout,
          exited: new Promise(() => {}),
        }),
      },
    );
    const rejected = pending.catch((error: unknown) => error);
    stdout.destroy(new Error("stdout failed"));
    expect(await rejected).toEqual(new Error("Codex app-server closed"));
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("falls back exactly once when completion races steering rejection", async () => {
    const fake = new FakeCodexTransport();
    await startCodexTurn(
      {
        prompt: "Initial",
        parentAgentId: "parent",
        cwd: "/repo",
        reasoningEffort: "xhigh",
      },
      { createTransport: () => fake.transport() },
    );
    fake.steerRace = true;
    const receipt = await sendCodexMessage({
      threadId: "thread-1",
      prompt: "Do not drop this",
      parentAgentId: "parent",
      cwd: "/repo",
    });
    expect(receipt.mode).toBe("new_turn");
    const turns = fake.requests.filter(({ method }) => method === "turn/start");
    expect(turns[0]?.params).toMatchObject({ effort: "xhigh" });
    expect(turns[1]?.params).not.toHaveProperty("effort");

    expect(
      fake.requests.filter((request) => request.method === "turn/steer"),
    ).toHaveLength(1);
    expect(
      fake.requests.filter((request) => request.method === "turn/start"),
    ).toHaveLength(2);
  });

  test("serializes concurrent idle messages and steers the second", async () => {
    const fake = new FakeCodexTransport();
    const initial = await startCodexTurn(
      { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
      { createTransport: () => fake.transport() },
    );
    const usage = (turnId: string, total: number, last: number) =>
      fake.send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: initial.threadId,
          turnId,
          tokenUsage: {
            total: { totalTokens: total },
            last: { totalTokens: last },
          },
        },
      });
    usage(initial.turnId, 40, 40);
    usage(initial.turnId, 60, 20);
    usage(initial.turnId, 60, 20);
    usage(initial.turnId, 400, -1);
    fake.complete("initial done");
    expect((await initial.completion).totalTokens).toBe(60);
    const receipts = await Promise.all([
      sendCodexMessage({
        threadId: "thread-1",
        prompt: "First",
        imagePaths: ["/tmp/start.png"],
        parentAgentId: "parent",
        cwd: "/repo",
      }),
      sendCodexMessage({
        threadId: "thread-1",
        prompt: "Second",
        imagePaths: ["/tmp/steer.png"],
        parentAgentId: "parent",
        cwd: "/repo",
      }),
    ]);
    for (const [method, path] of [
      ["turn/start", "/tmp/start.png"],
      ["turn/steer", "/tmp/steer.png"],
    ]) {
      expect(
        fake.requests.filter((req) => req.method === method).at(-1)?.params,
      ).toMatchObject({
        input: expect.arrayContaining([{ type: "localImage", path }]),
      });
    }
    expect(receipts.map((receipt) => receipt.mode)).toEqual([
      "new_turn",
      "steered",
    ]);
    usage(initial.turnId, 200, 140);
    usage(receipts[0]?.turnId ?? "", 83, 23);
    fake.complete("follow-up done");
    expect((await receipts[0]?.completion)?.totalTokens).toBe(23);
  });
});

describe("Codex capacity failures", () => {
  function turnStarts(fake: FakeCodexTransport) {
    return fake.requests.filter((request) => request.method === "turn/start");
  }

  test("does not report text again when a retried attempt repeats it", async () => {
    const fake = new FakeCodexTransport();
    const texts: string[] = [];
    const handle = await startCodexTurn(
      {
        prompt: "Implement it",
        parentAgentId: "parent",
        cwd: "/repo",
        onText: (text, phase) => texts.push(`${phase} ${text}`),
      },
      { createTransport: () => fake.transport(), sleep: async () => {} },
    );
    fake.item("item/completed", {
      type: "agentMessage",
      id: "m-1",
      phase: "commentary",
      text: "Checking the repo.",
    });
    fake.onTurnStarted = () => {
      fake.item("item/completed", {
        type: "agentMessage",
        id: "m-2",
        text: "Checking the repo.",
      });
      fake.item("item/completed", {
        type: "agentMessage",
        id: "partial",
        phase: "partial_answer",
        text: "Preview ready.",
      });
      fake.item("item/completed", {
        type: "agentMessage",
        id: "m-3",
        phase: "final_answer",
        text: "Tests pass.",
      });
      fake.complete("Tests pass.");
    };
    fake.fail();
    expect(await handle.completion).toMatchObject({ success: true });
    expect(turnStarts(fake)).toHaveLength(2);
    expect(texts).toEqual([
      "commentary Checking the repo.",
      "partial_answer Preview ready.",
      "final_answer Tests pass.",
    ]);
  });

  test.each(["commandExecution", "collabAgentToolCall", "subAgentActivity"])(
    "does not retry after %s",
    async (type) => {
      const fake = new FakeCodexTransport();
      let slept = false;
      const handle = await startCodexTurn(
        { prompt: "Implement it", parentAgentId: "parent", cwd: "/repo" },
        {
          createTransport: () => fake.transport(),
          sleep: async () => {
            slept = true;
          },
        },
      );
      fake.item("item/started", {
        type,
        id: "cmd-1",
        command: "touch file",
        status: "inProgress",
      });
      fake.fail();
      const result = await handle.completion;
      expect(result.error).toStartWith(CODEX_CAPACITY_ERROR);
      expect(slept).toBe(false);
      expect(turnStarts(fake)).toHaveLength(1);
    },
  );

  test("stops retrying when the turn is cancelled during backoff", async () => {
    const fake = new FakeCodexTransport();
    fake.failNextTurns = 3;
    const controller = new AbortController();
    const handle = await startCodexTurn(
      {
        prompt: "Implement it",
        parentAgentId: "parent",
        cwd: "/repo",
        signal: controller.signal,
      },
      {
        createTransport: () => fake.transport(),
        sleep: async () => controller.abort(),
      },
    );
    const result = await handle.completion;
    expect(result.error).toStartWith(CODEX_CAPACITY_ERROR);
    expect(turnStarts(fake)).toHaveLength(1);
  });

  test("interrupting during backoff skips the retry and leaves the finished turn alone", async () => {
    const fake = new FakeCodexTransport();
    const initial = await startCodexTurn(
      { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
      { createTransport: () => fake.transport() },
    );
    fake.complete("initial done");
    await initial.completion;
    fake.failNextTurns = 2;
    const receipt = await sendCodexMessage({
      threadId: "thread-1",
      prompt: "Follow up",
      parentAgentId: "parent",
      cwd: "/repo",
    });
    await receipt.interrupt?.();
    const result = await receipt.completion;
    expect(result?.error).toStartWith(CODEX_CAPACITY_ERROR);
    expect(turnStarts(fake)).toHaveLength(2);
    expect(turnStarts(fake)[1]?.params).toMatchObject({
      input: [{ type: "text", text: "Follow up" }],
    });
    expect(
      fake.requests.find((request) => request.method === "turn/interrupt"),
    ).toBeUndefined();
  });
});
