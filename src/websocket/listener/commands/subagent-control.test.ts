import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  clearAllSubagents,
  completeSubagent,
  getSubagents,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import type { SubagentResult } from "@/agent/subagents";
import type { AppServerClient } from "@/app-server-client";
import { REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS } from "@/tools/impl/claude-steer-timeouts";
import {
  clearNativeSessionCaptureForTests,
  rememberNativeSession,
} from "@/tools/impl/native-session-capture";
import {
  backgroundTasks,
  scheduleBackgroundTaskCleanup,
} from "@/tools/impl/process_manager";
import {
  launchRemoteExternalCodingAgent,
  sendRemoteExternalCodingAgentMessage,
} from "@/tools/impl/remote-external-coding-agent";
import type {
  LaunchSubagentCommand,
  SubagentMessageCommand,
  SubagentStopCommand,
} from "@/types/subagent-protocol";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createConversationRuntime } from "@/websocket/listener/runtime";
import {
  __resetSubagentControlDedupeForTests,
  handleSubagentMessageCommand,
  handleSubagentStopCommand,
} from "./subagent-control";
import { handleLaunchSubagentCommand } from "./subagents";

const nativeId = "claude_11111111-1111-4111-8111-111111111111";
const runtime = { agent_id: "agent-a", conversation_id: "conv-a" };

function fixture() {
  const parent = createConversationRuntime(
    createRuntime(),
    runtime.agent_id,
    runtime.conversation_id,
  );
  registerSubagent("subagent-1", "claude-code", "Work", "call-1", true, false, {
    agentId: runtime.agent_id,
    conversationId: runtime.conversation_id,
  });
  updateSubagent("subagent-1", { agentId: nativeId, status: "running" });
  const abortController = new AbortController();
  backgroundTasks.set("task-1", {
    description: "Work",
    subagentType: "claude-code",
    subagentId: "subagent-1",
    status: "running",
    startTime: new Date(),
    outputFile: "/tmp/out",
    abortController,
  });
  return { parent, abortController };
}

type FollowupDependencies = NonNullable<
  Parameters<typeof handleSubagentMessageCommand>[2]
>;
const trackedTask = {
  taskId: "task-follow",
  outputFile: "/tmp/follow",
  subagentId: "subagent-follow",
};

const workerEnv = {
  resolveSecretEnv: async () => ({}),
  resolveMcpReminder: async () => undefined,
};

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  clearAllSubagents();
  backgroundTasks.clear();
  __resetSubagentControlDedupeForTests();
  await clearNativeSessionCaptureForTests();
});

function evictedFixture() {
  jest.useFakeTimers();
  const { parent } = fixture();
  rememberNativeSession(
    "claude_code",
    nativeId.slice("claude_".length),
    { agentId: runtime.agent_id, conversationId: runtime.conversation_id },
    "http://localhost:8283",
  );
  const task = backgroundTasks.get("task-1");
  if (task) task.status = "completed";
  scheduleBackgroundTaskCleanup("task-1");
  completeSubagent("subagent-1", { success: true, result: "Done" });
  jest.advanceTimersByTime(5 * 60_000 + 1);
  expect(backgroundTasks.has("task-1")).toBe(false);
  expect(getSubagents()[0]?.status).toBe("completed");
  return { parent };
}

describe("remote external subagent control", () => {
  test("caller cancellation reaches a pending repository launch before a native session exists", async () => {
    const { parent } = fixture();
    const caller = new AbortController();
    const waiting = Promise.withResolvers<AbortSignal>();
    const client = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
      launchSubagent: (command: LaunchSubagentCommand) =>
        handleLaunchSubagentCommand(
          command,
          parent,
          undefined,
          async ({ signal }) => {
            if (!signal) throw new Error("Missing launch signal");
            waiting.resolve(signal);
            return new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          },
        ),
      stopSubagent: (command: SubagentStopCommand) =>
        handleSubagentStopCommand(command, parent),
    } as unknown as AppServerClient;
    const launched = launchRemoteExternalCodingAgent(
      {
        type: "codex",
        computer: "cloud",
        parentScope: {
          agentId: runtime.agent_id,
          conversationId: runtime.conversation_id,
        },
        cloudOptions: {
          githubRepositories: [{ owner: "example", repo: "project" }],
        },
        description: "Review the project",
        prompt: "Review the project",
        signal: caller.signal,
      },
      {
        resolveComputer: async () => ({
          connectionId: "conn-test",
          environment: {
            ...remoteEnvironment(),
            metadata: { launch_subagent_notify_caller: true },
          },
        }),
        connect: async () => client,
        spawn: () => {
          throw new Error("Unexpected follower");
        },
      },
    );
    const worker = await waiting.promise;
    const reason = new Error("Handoff cancelled");
    caller.abort(reason);
    await expect(launched).rejects.toBe(reason);
    expect(worker.aborted).toBe(true);
  });

  test("rejects a subagent owned by another runtime", async () => {
    const { parent } = fixture();
    const response = await handleSubagentMessageCommand(
      {
        type: "subagent_message",
        request_id: "wrong-scope",
        runtime: { agent_id: "agent-b", conversation_id: "conv-b" },
        agent_id: nativeId,
        message: "Continue",
      },
      parent,
    );
    expect(response).toMatchObject({ success: false });
  });

  for (const evicted of [false, true]) {
    test(`accepts a same-agent handoff and rejects another agent (${evicted ? "persisted session" : "live task"})`, async () => {
      if (evicted) evictedFixture();
      else {
        fixture();
        const task = backgroundTasks.get("task-1");
        if (task) task.completion = Promise.resolve();
      }
      for (const agentId of [runtime.agent_id, "agent-other"]) {
        const scope = { agent_id: agentId, conversation_id: "conv-handoff" };
        const parent = createConversationRuntime(
          createRuntime(),
          scope.agent_id,
          scope.conversation_id,
        );
        let trackedScope: unknown;
        let completion: Promise<SubagentResult> | undefined;
        let sends = 0;
        const response = await handleSubagentMessageCommand(
          {
            type: "subagent_message",
            request_id: `handoff-${agentId}`,
            runtime: scope,
            agent_id: nativeId,
            message: "Continue here",
          },
          parent,
          {
            workerEnv,
            sendClaude: async () => {
              sends += 1;
              return {
                mode: "resumed",
                sessionId: nativeId,
                completion: Promise.resolve({
                  agentId: nativeId,
                  success: true,
                  report: "Done",
                }),
                interrupt: async () => {},
              };
            },
            track: (args) => {
              trackedScope = args.parentScope;
              completion = args.completion;
              return {
                taskId: "followup",
                outputFile: "/tmp/followup",
                subagentId: "followup",
              };
            },
          },
        );
        const owned = agentId === runtime.agent_id;
        expect(response.success).toBe(owned);
        await completion;
        expect(sends).toBe(owned ? 1 : 0);
        if (owned) {
          expect(response).toMatchObject({ delivery: "resumed" });
          expect(trackedScope).toMatchObject({
            agentId,
            conversationId: scope.conversation_id,
          });
        }
        const stopped = await handleSubagentStopCommand(
          {
            type: "subagent_stop",
            request_id: `handoff-stop-${agentId}`,
            runtime: scope,
            agent_id: nativeId,
          },
          parent,
        );
        expect(stopped.success).toBe(owned);
      }
    });
  }

  test("deduplicates a retried request ID", async () => {
    const { parent } = fixture();
    let calls = 0;
    const command = {
      type: "subagent_message" as const,
      request_id: "duplicate",
      runtime,
      agent_id: nativeId,
      message: "Only once",
    };
    const deps = {
      workerEnv,
      hasActiveTurn: () => true,
      sendClaude: async () => {
        calls += 1;
        return { mode: "steered" as const, sessionId: nativeId };
      },
    };
    const [first, second] = await Promise.all([
      handleSubagentMessageCommand(command, parent, deps),
      handleSubagentMessageCommand(command, parent, deps),
    ]);
    expect(calls).toBe(1);
    expect(second).toEqual(first);
  });

  test("reconnects a closed follow-up socket without steering twice, even during a slow steer", async () => {
    const { parent } = fixture();
    const started = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<{
      mode: "steered";
      sessionId: string;
    }>();
    let now = 0;
    let steers = 0;
    const deps = {
      workerEnv,
      hasActiveTurn: () => true,
      now: () => now,
      sendClaude: async () => {
        steers++;
        started.resolve();
        return receipt.promise;
      },
    };
    const commands: SubagentMessageCommand[] = [];
    const pending: Promise<unknown>[] = [];
    const closes = [jest.fn(), jest.fn()];
    const clients = closes.map(
      (close, attempt) =>
        ({
          close,
          onMessage: () => () => {},
          onDisconnect: () => () => {},
          sendSubagentMessage: async (command: SubagentMessageCommand) => {
            commands.push(command);
            const response = handleSubagentMessageCommand(
              command,
              parent,
              deps,
            );
            pending.push(response);
            if (attempt === 0) {
              await started.promise;
              now = 31_000;
              throw new Error("App-server socket closed");
            }
            receipt.resolve({ mode: "steered", sessionId: nativeId });
            return response;
          },
        }) as unknown as AppServerClient,
    );
    let attempts = 0;
    const resolvedIds: string[] = [];
    const result = await sendRemoteExternalCodingAgentMessage(
      {
        agentId: `${nativeId}@computer`,
        parentScope: {
          agentId: runtime.agent_id,
          conversationId: runtime.conversation_id,
        },
        message: "Only once",
        toolCallId: "follow-up-1",
      },
      {
        resolveComputer: async () => ({
          connectionId: `conn-${resolvedIds.length + 1}`,
          environment: remoteEnvironment(),
        }),
        connect: async (id) => {
          resolvedIds.push(id);
          return clients[attempts++] as AppServerClient;
        },
      },
    );
    await Promise.all(pending);
    expect(result).toEqual({ delivery: "steered" });
    expect(resolvedIds).toEqual(["conn-1", "conn-2"]);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toEqual(commands[0]);
    expect(steers).toBe(1);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
    now = 60_000;
    await handleSubagentMessageCommand(
      commands[0] as SubagentMessageCommand,
      parent,
      deps,
    );
    expect(steers).toBe(1);
  });

  test("evicts a stuck pending steer after the caller retry budget cap", async () => {
    const { parent } = fixture();
    const started = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ] as const;
    const receipts = [
      Promise.withResolvers<{ mode: "steered"; sessionId: string }>(),
      Promise.withResolvers<{ mode: "steered"; sessionId: string }>(),
    ] as const;
    let now = 0;
    let steers = 0;
    const command: SubagentMessageCommand = {
      type: "subagent_message",
      request_id: "stuck-steer",
      runtime,
      agent_id: nativeId,
      message: "Only retry after the cap",
    };
    const deps = {
      workerEnv,
      hasActiveTurn: () => true,
      now: () => now,
      sendClaude: async () => {
        const attempt = steers++;
        started[attempt]?.resolve();
        const receipt = receipts[attempt];
        if (!receipt) throw new Error("Unexpected extra steer");
        return receipt.promise;
      },
    };
    const original = handleSubagentMessageCommand(command, parent, deps);
    await started[0].promise;
    now = REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS - 1;
    const beforeCap = handleSubagentMessageCommand(command, parent, deps);
    expect(steers).toBe(1);

    now = REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS + 1;
    const afterCap = handleSubagentMessageCommand(command, parent, deps);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(steers).toBe(2);

    receipts[0].resolve({ mode: "steered", sessionId: nativeId });
    await Promise.all([original, beforeCap]);
    now += 31_000;
    const retry = handleSubagentMessageCommand(command, parent, deps);
    receipts[1].resolve({ mode: "steered", sessionId: nativeId });
    await Promise.all([afterCap, retry]);
    expect(steers).toBe(2);
  });

  test("delivers the same request ID from different parents", async () => {
    const { parent: firstParent } = fixture();
    const secondRuntime = { agent_id: "agent-b", conversation_id: "conv-b" };
    const secondParent = createConversationRuntime(
      createRuntime(),
      secondRuntime.agent_id,
      secondRuntime.conversation_id,
    );
    registerSubagent(
      "subagent-2",
      "claude-code",
      "Other work",
      "call-2",
      true,
      false,
      {
        agentId: secondRuntime.agent_id,
        conversationId: secondRuntime.conversation_id,
      },
    );
    updateSubagent("subagent-2", { agentId: nativeId, status: "running" });
    backgroundTasks.set("task-2", {
      description: "Other work",
      subagentType: "claude-code",
      subagentId: "subagent-2",
      status: "running",
      startTime: new Date(),
      outputFile: "/tmp/out-2",
      abortController: new AbortController(),
    });
    let calls = 0;
    const sendClaude = async () => {
      calls += 1;
      return { mode: "steered" as const, sessionId: nativeId };
    };
    const command = {
      type: "subagent_message" as const,
      request_id: "same-request",
      agent_id: nativeId,
      message: "Continue",
    };

    const [first, second] = await Promise.all([
      handleSubagentMessageCommand({ ...command, runtime }, firstParent, {
        workerEnv,
        hasActiveTurn: () => true,
        sendClaude,
      }),
      handleSubagentMessageCommand(
        { ...command, runtime: secondRuntime },
        secondParent,
        { workerEnv, sendClaude, hasActiveTurn: () => true },
      ),
    ]);

    expect(calls).toBe(2);
    expect(first).toMatchObject({ success: true });
    expect(second).toMatchObject({ success: true });
  });

  test("serializes distinct idle follow-ups through startup", async () => {
    const { parent } = fixture();
    const startup = Promise.withResolvers<void>();
    const firstTurn = Promise.withResolvers<SubagentResult>();
    const sent: string[] = [];
    const completions: Promise<SubagentResult>[] = [];
    const deps: FollowupDependencies = {
      workerEnv,
      sendClaude: async ({ prompt }) => {
        sent.push(prompt);
        if (prompt !== "first")
          return {
            mode: "steered",
            sessionId: nativeId,
            queued: prompt === "third",
          };
        await startup.promise;
        return {
          mode: "resumed",
          sessionId: nativeId,
          completion: firstTurn.promise,
          interrupt: async () => {},
        };
      },
      track: ({ completion }) => {
        completions.push(completion);
        return trackedTask;
      },
    };
    const send = (message: string) =>
      handleSubagentMessageCommand(
        {
          type: "subagent_message",
          request_id: message,
          runtime,
          agent_id: nativeId,
          message,
        },
        parent,
        deps,
      );
    expect(await send("first")).toMatchObject({ delivery: "resumed" });
    const second = send("second");
    const retry = send("second");
    const third = send("third");
    expect(sent).not.toContain("second");
    startup.resolve();
    expect(await second).toMatchObject({ delivery: "steered" });
    expect(await retry).toEqual(await second);
    expect(await third).toMatchObject({ delivery: "queued" });
    expect(sent).toEqual(["first", "second", "third"]);
    expect(completions).toHaveLength(1);
    firstTurn.resolve({ agentId: nativeId, success: true, report: "Done" });
    await completions[0];
  });

  test("a continuation during startup shares the original task and result", async () => {
    const { parent } = fixture();
    const threadId = "11111111-1111-4111-8111-111111111111";
    const agent_id = `codex_${threadId}`;
    updateSubagent("subagent-1", { agentId: agent_id });
    const startup = Promise.withResolvers<void>();
    const turn = Promise.withResolvers<SubagentResult>();
    const completions: Promise<SubagentResult>[] = [];
    const deps: FollowupDependencies = {
      workerEnv,
      sendCodex: async ({ prompt }) => {
        await startup.promise;
        return {
          mode: prompt === "first" ? "new_turn" : "continued",
          threadId,
          turnId: "turn",
          completion: turn.promise,
          interrupt: async () => {},
        };
      },
      track: ({ completion }) => {
        completions.push(completion);
        return trackedTask;
      },
    };
    const send = (message: string) =>
      handleSubagentMessageCommand(
        {
          type: "subagent_message",
          request_id: message,
          runtime,
          agent_id,
          message,
        },
        parent,
        deps,
      );
    expect(await send("first")).toMatchObject({ delivery: "resumed" });
    const next = send("continue");
    startup.resolve();
    expect(await next).toMatchObject({ delivery: "steered" });
    turn.resolve({ agentId: agent_id, success: true, report: "Done" });
    expect(await Promise.all(completions)).toEqual([
      { agentId: agent_id, success: true, report: "Done" },
    ]);
  });

  test("interrupts untracked resumed work and allows the request to retry", async () => {
    const { parent } = fixture();
    let interrupts = 0;
    let sends = 0;
    let captures = 0;
    const command = {
      type: "subagent_message" as const,
      request_id: "tracking-failure",
      runtime,
      agent_id: nativeId,
      message: "Continue",
    };
    const deps: FollowupDependencies = {
      workerEnv,
      hasActiveTurn: () => true,
      sendClaude: async (options) => {
        sends += 1;
        await options.beforeStart?.();
        return {
          mode: "resumed" as const,
          sessionId: nativeId,
          completion: Promise.resolve({
            agentId: nativeId,
            success: false,
            report: "Interrupted",
          } satisfies SubagentResult),
          interrupt: async () => {
            interrupts += 1;
          },
        };
      },
      reserveCapture: async () => ({
        capture: async () => {
          captures += 1;
        },
      }),
      track: (() => {
        throw new Error("tracking failed");
      }) as never,
    };

    const first = await handleSubagentMessageCommand(command, parent, deps);
    await Promise.resolve();
    const second = await handleSubagentMessageCommand(command, parent, deps);

    expect(first).toMatchObject({ success: false, error: "tracking failed" });
    expect(second).toMatchObject({ success: false, error: "tracking failed" });
    expect(interrupts).toBe(2);
    expect(sends).toBe(2);
    expect(captures).toBe(2);
  });
});

function remoteEnvironment() {
  return {
    id: "env-test",
    connectionId: "conn-test",
    deviceId: "computer",
    connectionName: "computer",
    organizationId: "org-test",
    podId: null,
    connectedAt: null,
    lastHeartbeat: Date.now(),
    lastSeenAt: 1,
    firstSeenAt: 1,
    metadata: { subagent_message: true },
  };
}
