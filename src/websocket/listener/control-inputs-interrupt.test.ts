import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { bash } from "@/tools/impl/bash";

let previousBackendMode = resolveBackendMode();
beforeEach(() => {
  previousBackendMode = resolveBackendMode();
  setConfiguredBackendMode("local");
});
afterEach(() => setConfiguredBackendMode(previousBackendMode));

import { monitor } from "@/tools/impl/monitor";
import { MONITOR_EVENT_BATCH_MS } from "@/tools/impl/monitor-event-stream";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import { addToMessageQueue } from "@/utils/message-queue-bridge";
import { handleAbortMessageInput } from "./control-inputs";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import {
  clearProcessServices,
  installProcessEventRouting,
} from "./process-services";
import { scheduleQueuePump } from "./queue";
import { hasInterruptedCacheForScope, setActiveRuntime } from "./runtime";
import type { ListenerTransport } from "./transport";
import { finishListenerTurn } from "./turn-terminal";
import type { IncomingMessage, StartListenerOptions } from "./types";

const MONITOR_WAIT_TIMEOUT_MS = process.platform === "win32" ? 15_000 : 4_000;
const MONITOR_TEST_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 15_000;

function requireFixture<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing interrupt test fixture");
  return value;
}

function createOpenTransport(): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {},
  };
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for listener interrupt state");
}

describe("listener interrupt queue handoff", () => {
  afterEach(() => setActiveRuntime(null));

  test(
    "abort preserves earlier-turn Monitor sources",
    async () => {
      const listener = createRuntime();
      const socket = createOpenTransport();
      const options = {} as StartListenerOptions;
      const scopes = [
        { agentId: "agent-monitor-a", conversationId: "shared" },
        { agentId: "agent-monitor-a", conversationId: "other" },
        { agentId: "agent-monitor-b", conversationId: "shared" },
      ];
      const runtimes = scopes.map((scope) =>
        getOrCreateScopedRuntime(listener, scope.agentId, scope.conversationId),
      );
      const target = requireFixture(runtimes[0]);
      const scratchpad = mkdtempSync(join(tmpdir(), "interrupt-monitors-"));
      const previousScratchpad = process.env.LETTA_SCRATCHPAD;
      process.env.LETTA_SCRATCHPAD = scratchpad;
      const taskIds: string[] = [];
      const peers: WebSocket[] = [];
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      server.on("connection", (peer) => peers.push(peer));
      const processQueuedTurn = mock(async (_incoming: IncomingMessage) => {});
      setActiveRuntime(listener);
      addToMessageQueue({
        kind: "task_notification",
        text: "Unrelated background task completed",
        agentId: "agent-unrelated-completion",
        conversationId: "unrelated-completion",
      });
      installProcessEventRouting({
        runtime: listener,
        processTransport: socket,
        opts: options,
        processQueuedTurn,
      });
      try {
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("No WS port");
        const earlier = target.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
        for (const runtime of runtimes.slice(1)) {
          runtime.turnLifecycle.begin({
            origin: "message",
            workingDirectory: process.cwd(),
          });
        }
        const script = join(scratchpad, "source.js");
        writeFileSync(
          script,
          "console.log(process.pid); setInterval(() => {}, 1000);",
        );
        const command = await monitor({
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
          description: "target command",
          persistent: true,
          parentScope: scopes[0],
        });
        taskIds.push(command.taskId);
        for (const scope of scopes) {
          const result = await monitor({
            ws: { url: `ws://127.0.0.1:${address.port}` },
            description: `socket ${scope.agentId}/${scope.conversationId}`,
            persistent: true,
            parentScope: scope,
          });
          taskIds.push(result.taskId);
          await waitFor(
            () => peers.length === taskIds.length - 1,
            MONITOR_WAIT_TIMEOUT_MS,
          );
        }
        const beforeBash = new Set(backgroundProcesses.keys());
        await bash({
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
          description: "ordinary background task survives turn interruption",
          run_in_background: true,
          parentScope: scopes[0],
        });
        const bashId = requireFixture(
          [...backgroundProcesses.keys()].find((id) => !beforeBash.has(id)),
        );
        taskIds.push(bashId);
        const bashState = requireFixture(backgroundProcesses.get(bashId));
        await waitFor(
          () => (bashState.totalStdoutLines ?? 0) > 0,
          MONITOR_WAIT_TIMEOUT_MS,
        );
        const bashPid = Number(
          readFileSync(requireFixture(bashState.outputFile), "utf8").trim(),
        );
        expect(bashPid).toBeGreaterThan(0);
        const commandState = requireFixture(
          backgroundProcesses.get(command.taskId),
        );
        await waitFor(
          () =>
            readFileSync(requireFixture(commandState.outputFile), "utf8").trim()
              .length > 0,
          MONITOR_WAIT_TIMEOUT_MS,
        );
        const pid = Number(
          readFileSync(requireFixture(commandState.outputFile), "utf8").trim(),
        );
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, 0);
        await waitFor(
          () => target.queueRuntime.length > 0,
          MONITOR_WAIT_TIMEOUT_MS,
        );
        finishListenerTurn(target, earlier, {
          stopReason: "end_turn",
          socket,
          agentId: requireFixture(scopes[0]).agentId,
          conversationId: requireFixture(scopes[0]).conversationId,
        });
        const later = target.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
        target.turnLifecycle.setRunId(later, "run-later");
        const baseline = target.queueRuntime.peek().map((item) => item.id);
        requireFixture(peers[0]).send("buffered-before-interrupt");
        const wsState = requireFixture(
          backgroundProcesses.get(requireFixture(taskIds[1])),
        );
        await waitFor(
          () =>
            readFileSync(requireFixture(wsState.outputFile), "utf8").includes(
              "buffered-before-interrupt",
            ),
          MONITOR_WAIT_TIMEOUT_MS,
        );
        expect(target.queueRuntime.peek().map((item) => item.id)).toEqual(
          baseline,
        );
        const cancellation = createDeferred();
        expect(
          await handleAbortMessageInput(
            listener,
            {
              command: {
                type: "abort_message",
                runtime: {
                  agent_id: requireFixture(scopes[0]).agentId,
                  conversation_id: requireFixture(scopes[0]).conversationId,
                },
                run_id: "run-later",
              },
              socket,
              opts: options,
              processQueuedTurn,
            },
            {
              cancelRun: async () => cancellation.promise,
              cancelConversation: async () => {},
            },
          ),
        ).toBe(true);
        expect(commandState.status).toBe("running");
        expect(wsState.status).toBe("running");
        expect(requireFixture(peers[0]).readyState).toBe(1);
        process.kill(pid, 0);
        for (const peer of peers) peer.send("still-delivering-after-interrupt");
        await waitFor(
          () =>
            runtimes.every((runtime) =>
              JSON.stringify(runtime.queueRuntime.peek()).includes(
                "still-delivering-after-interrupt",
              ),
            ),
          MONITOR_WAIT_TIMEOUT_MS,
        );
        await Bun.sleep(MONITOR_EVENT_BATCH_MS * 2);
        expect(JSON.stringify(target.queueRuntime.peek())).toContain(
          "buffered-before-interrupt",
        );
        for (const id of taskIds.slice(0, -1))
          expect(backgroundProcesses.get(id)?.status).toBe("running");
        for (const runtime of runtimes) {
          expect(JSON.stringify(runtime.queueRuntime.peek())).toContain(
            "still-delivering-after-interrupt",
          );
        }
        expect(bashState.status).toBe("running");
        process.kill(bashPid, 0);
        expect(
          processQueuedTurn.mock.calls.filter(([incoming]) =>
            scopes.some(
              (scope) =>
                incoming.agentId === scope.agentId &&
                incoming.conversationId === scope.conversationId,
            ),
          ),
        ).toEqual([]);
        cancellation.resolve();
      } finally {
        for (const id of taskIds) {
          const state = backgroundProcesses.get(id);
          if (state) {
            state.completionNotificationSuppressed = true;
            state.status = "failed";
            state.process.kill("SIGKILL");
            clearBackgroundProcessCleanup(id);
            backgroundProcesses.delete(id);
          }
        }
        for (const peer of peers) peer.terminate();
        server.close();
        clearProcessServices(listener);
        if (previousScratchpad === undefined)
          delete process.env.LETTA_SCRATCHPAD;
        else process.env.LETTA_SCRATCHPAD = previousScratchpad;
        rmSync(scratchpad, { recursive: true, force: true });
      }
    },
    MONITOR_TEST_TIMEOUT_MS,
  );

  test("does not release the next turn before cancellation fallback settles", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socket = createOpenTransport();
    const options = {} as StartListenerOptions;
    const oldLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(oldLease, "run-old");
    const cancellation = createDeferred();
    const cancelRun = mock(async (_agentId: string, _runId: string) => {
      throw new Error("run-scoped cancellation unavailable");
    });
    const cancelConversation = mock(
      async (_agentId: string, _conversationId: string) => cancellation.promise,
    );
    const processedTurns: IncomingMessage[] = [];
    const processQueuedTurn = mock(async (incoming: IncomingMessage) => {
      processedTurns.push(incoming);
    });
    setActiveRuntime(listener);

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: {
              agent_id: "agent-1",
              conversation_id: "conv-1",
            },
            run_id: "run-old",
          },
          socket,
          opts: options,
          processQueuedTurn,
        },
        { cancelRun, cancelConversation },
      ),
    ).toBe(true);

    const queued = enqueueInboundUserMessage(runtime, {
      type: "message",
      agentId: "agent-1",
      conversationId: "conv-1",
      messages: [{ role: "user", content: "kill the looping subagent" }],
    });
    expect(queued).toBe(true);
    scheduleQueuePump(runtime, socket, options, processQueuedTurn);

    expect(
      finishListenerTurn(runtime, oldLease, {
        stopReason: "cancelled",
        socket,
        runId: "run-old",
        agentId: "agent-1",
        conversationId: "conv-1",
      }).finished,
    ).toBe(true);

    await waitFor(
      () => !runtime.queuePumpActive && !runtime.queuePumpScheduled,
    );
    expect(runtime.turnLifecycle.kind).toBe("cancelling");
    expect(runtime.queueRuntime.length).toBe(1);
    expect(processedTurns).toEqual([]);
    expect(cancelRun).toHaveBeenCalledWith("agent-1", "run-old");
    expect(cancelConversation).toHaveBeenCalledWith("agent-1", "conv-1");

    cancellation.resolve();
    await waitFor(
      () =>
        runtime.turnLifecycle.kind === "idle" &&
        runtime.queueRuntime.length === 0 &&
        processedTurns.length === 1,
    );

    expect(processedTurns[0]?.messages).toEqual([
      {
        role: "user",
        content: "kill the looping subagent",
        otid: expect.any(String),
      },
    ]);
    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(cancelConversation).toHaveBeenCalledTimes(1);
    expect(processQueuedTurn).toHaveBeenCalledTimes(1);
  });

  test("explicit abort upgrades current transport cancellation but rejects it after replacement", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, null, "conv-replaced");
    const socket = createOpenTransport();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(lease, "run-disconnected");
    runtime.turnLifecycle.setExecutingToolCallIds(lease, ["tool-disconnected"]);
    runtime.turnLifecycle.requestCancellation({ cause: "transport" });
    const cancellation = createDeferred();
    const cancelConversationRun = mock(async () => cancellation.promise);
    const forgotWork = mock(() => {});
    setActiveRuntime(listener);

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: { agent_id: null, conversation_id: "conv-replaced" },
            run_id: "run-disconnected",
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        { cancelConversationRun },
      ),
    ).toBe(true);
    expect(cancelConversationRun).toHaveBeenCalledWith(
      "conv-replaced",
      "run-disconnected",
    );
    expect(runtime.pendingInterruptedResults).toEqual([
      {
        type: "tool",
        tool_call_id: "tool-disconnected",
        tool_return: "Interrupted by user",
        status: "error",
      },
    ]);

    const finished = finishListenerTurn(runtime, lease, {
      stopReason: "cancelled",
      socket,
      runId: "run-disconnected",
      agentId: null,
      conversationId: "conv-replaced",
      forgetWork: forgotWork,
    });
    expect(finished.interruptionCause).toBe("explicit_user");
    expect(forgotWork).toHaveBeenCalledTimes(1);
    expect(runtime.turnLifecycle.kind).toBe("cancelling");

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: { agent_id: null, conversation_id: "conv-replaced" },
            run_id: "run-disconnected",
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        { cancelConversationRun },
      ),
    ).toBe(false);
    expect(cancelConversationRun).toHaveBeenCalledTimes(1);

    cancellation.resolve();
    await waitFor(() => runtime.turnLifecycle.kind === "idle");
    const replacementLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(replacementLease, "run-replacement");

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: { agent_id: null, conversation_id: "conv-replaced" },
            run_id: "run-disconnected",
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        { cancelConversationRun },
      ),
    ).toBe(false);
    expect(runtime.turnLifecycle.isCurrent(replacementLease)).toBe(true);
    expect(cancelConversationRun).toHaveBeenCalledTimes(1);
  });

  test("targets the exact run without conversation-wide fallback when agent_id is null", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, null, "conv-null-owner");
    const socket = createOpenTransport();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(lease, "run-target");
    const cancellation = createDeferred();
    const cancelConversationRun = mock(
      async (_conversationId: string, _runId?: string | null) =>
        cancellation.promise,
    );
    const cancelConversation = mock(
      async (_agentId: string, _conversationId: string) => {},
    );
    setActiveRuntime(listener);

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: {
              agent_id: null,
              conversation_id: "conv-null-owner",
            },
            run_id: "run-target",
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        { cancelConversationRun, cancelConversation },
      ),
    ).toBe(true);

    expect(runtime.pendingInterruptedContext?.agentId).toBeNull();
    expect(
      hasInterruptedCacheForScope(listener, {
        agent_id: null,
        conversation_id: "conv-null-owner",
      }),
    ).toBe(true);

    expect(
      finishListenerTurn(runtime, lease, {
        stopReason: "cancelled",
        socket,
        runId: "run-target",
        agentId: null,
        conversationId: "conv-null-owner",
      }).finished,
    ).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("cancelling");
    expect(cancelConversationRun).toHaveBeenCalledWith(
      "conv-null-owner",
      "run-target",
    );
    expect(cancelConversation).not.toHaveBeenCalled();

    cancellation.resolve();
    await waitFor(() => runtime.turnLifecycle.kind === "idle");
  });

  test("releases the cancellation fence when exact API cancellation is unavailable", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, null, "conv-api");
    const socket = createOpenTransport();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(lease, "run-api");
    const cancelConversationRun = mock(async () => {
      throw new Error("exact API cancellation is unavailable");
    });
    setActiveRuntime(listener);

    expect(
      await handleAbortMessageInput(
        listener,
        {
          command: {
            type: "abort_message",
            runtime: {
              agent_id: null,
              conversation_id: "conv-api",
            },
            run_id: "run-api",
          },
          socket,
          opts: {} as StartListenerOptions,
          processQueuedTurn: async () => {},
        },
        { cancelConversationRun },
      ),
    ).toBe(true);

    expect(
      finishListenerTurn(runtime, lease, {
        stopReason: "cancelled",
        socket,
        runId: "run-api",
        agentId: null,
        conversationId: "conv-api",
      }).finished,
    ).toBe(true);
    await waitFor(() => runtime.turnLifecycle.kind === "idle");
    expect(cancelConversationRun).toHaveBeenCalledTimes(1);
  });
});
