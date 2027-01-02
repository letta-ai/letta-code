import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAllSubagents } from "@/agent/subagent-state";
import * as api from "@/backend/api/subagents";
import { trackExternalFollowupCompletion } from "@/tools/impl/external-coding-agent-task";
import { clearNativeSessionCaptureForTests } from "@/tools/impl/native-session-capture";
import { persistNativeSessionOwner } from "@/tools/impl/native-session-owner";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createConversationRuntime } from "@/websocket/listener/runtime";
import {
  handleSubagentMessageCommand,
  handleSubagentStopCommand,
} from "./subagent-control";

const workerEnv = {
  resolveSecretEnv: async () => ({}),
  resolveMcpReminder: async () => undefined,
};

function fixture(cloudSkillRepositories?: string[]) {
  const sessionId = randomUUID();
  const runtime = {
    agent_id: "agent-a",
    conversation_id: "conv-a",
    acting_user_id: "user-a",
  };
  persistNativeSessionOwner("claude_code", sessionId, {
    agentId: runtime.agent_id,
    conversationId: runtime.conversation_id,
    cloudSkillRepositories,
  });
  const command = {
    type: "subagent_message" as const,
    request_id: randomUUID(),
    agent_id: `claude_${sessionId}`,
    runtime,
    message: "  Continue.\n\nKeep this paragraph.  ",
  };
  const parent = createConversationRuntime(
    createRuntime(),
    runtime.agent_id,
    runtime.conversation_id,
  );
  return {
    command,
    parent,
    sessionId,
    workerSessionId: `${command.agent_id}@laptop`,
  };
}

afterEach(async () => {
  mock.restore();
  clearAllSubagents();
  backgroundTasks.clear();
  await clearNativeSessionCaptureForTests();
});

test.each([false, true])(
  "the executing worker writes terminal status while publishing the result (%s)",
  async (publishResult) => {
    const { command, parent, sessionId, workerSessionId } = fixture();
    const update = mock((_change: { status?: string }) => {});
    const writer = spyOn(api, "resumeSubagentWriter").mockReturnValue({
      found: Promise.resolve(true),
      update,
    });
    let completion: Promise<unknown> | undefined;
    let outputFile = "";
    const response = await handleSubagentMessageCommand(
      {
        ...command,
        persist_status: true,
        ...(publishResult && { publish_result: true as const }),
        worker_session_id: workerSessionId,
      },
      parent,
      {
        workerEnv,
        deviceId: "laptop",
        hasActiveTurn: () => false,
        reserveCapture: async () => ({ capture: async () => {} }),
        sendClaude: async (options) => {
          expect(options.prompt).toBe(command.message);
          await options.beforeStart?.();
          options.onText?.("Progress before terminal result");
          return {
            mode: "resumed",
            sessionId,
            interrupt: async () => {},
            completion: Promise.resolve({
              agentId: command.agent_id,
              success: true,
              report: "Done",
            }),
          };
        },
        track: (args) => {
          expect(args).toMatchObject({
            publishResult,
            emitCompletionNotification: false,
          });
          const task = trackExternalFollowupCompletion(args);
          completion = backgroundTasks.get(task.taskId)?.completion;
          outputFile = task.outputFile;
          return task;
        },
      },
    );
    expect(response).toMatchObject({
      success: true,
      delivery: "resumed",
      worker_persists_status: true,
    });
    expect(completion).toBeDefined();
    await completion;
    expect(await readFile(outputFile, "utf8")).toContain(
      "Progress before terminal result",
    );
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith(
      "conv-a",
      { worker_session_id: workerSessionId },
      "user-a",
      true,
    );
    expect(
      update.mock.calls.filter(([change]) => change.status === "completed"),
    ).toHaveLength(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "completed",
        worker_session_id: workerSessionId,
      }),
    );
  },
);

test.each([{}, { notify_parent_on_completion: true }])(
  "publishes resumed results with notification options %j",
  async (fields) => {
    const { command, parent, sessionId } = fixture();
    let completion: Promise<unknown> | undefined;
    const result = await handleSubagentMessageCommand(
      { ...command, ...fields },
      parent,
      {
        workerEnv,
        hasActiveTurn: () => false,
        sendClaude: async () => ({
          mode: "resumed",
          sessionId,
          interrupt: async () => {},
          completion: Promise.resolve({
            agentId: command.agent_id,
            success: true,
            report: "Done",
          }),
        }),
        track: (args) => {
          expect(args).toMatchObject({
            publishResult: true,
            emitCompletionNotification: "notify_parent_on_completion" in fields,
          });
          completion = args.completion;
          return {
            taskId: "task-follow",
            outputFile: "/tmp/follow",
            subagentId: "subagent-follow",
          };
        },
      },
    );
    expect(result).toMatchObject({ delivery: "resumed" });
    await completion;
  },
);

test.each([
  "wrong session",
  "wrong device",
  "wrong parent",
  "wrong conversation",
])("rejects a %s before steering", async (mismatch) => {
  const { command, workerSessionId } = fixture();
  const runtime = {
    agent_id: mismatch === "wrong parent" ? "agent-b" : "agent-a",
    conversation_id: mismatch === "wrong conversation" ? "conv-b" : "conv-a",
  };
  const parent = createConversationRuntime(
    createRuntime(),
    runtime.agent_id,
    runtime.conversation_id,
  );
  const send = mock(async () => ({
    mode: "steered" as const,
    sessionId: command.agent_id,
  }));
  const result = await handleSubagentMessageCommand(
    {
      ...command,
      runtime,
      ...(mismatch === "wrong conversation"
        ? { persist_status: true }
        : {
            worker_session_id:
              mismatch === "wrong session" ? randomUUID() : workerSessionId,
          }),
    },
    parent,
    {
      workerEnv,
      deviceId: mismatch === "wrong device" ? "desktop" : "laptop",
      hasActiveTurn: () => true,
      sendClaude: send,
    },
  );
  expect(result.success).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

test.each(["resume", "stop"])(
  "a restored worker and its pending steer share one clone wait on %s",
  async (action) => {
    const { command, parent, sessionId } = fixture(["project"]);
    const directory = await mkdtemp(join(tmpdir(), "worker-clone-"));
    const skills = join(directory, "skills");
    const waiting = Promise.withResolvers<AbortSignal | undefined>();
    const cloned = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const sent: string[] = [];
    const roots: (string[] | undefined)[] = [];
    const send = (message: string) =>
      handleSubagentMessageCommand(
        { ...command, message, request_id: randomUUID() },
        parent,
        {
          workerEnv: {
            ...workerEnv,
            env: { LETTA_EXTERNAL_SKILLS_DIRECTORY: skills },
          },
          waitForCloudRepositoryClones: async (repositories, options) => {
            if (!options?.signal || repositories.join() !== "project")
              throw new Error("Missing clone context");
            waiting.resolve(options.signal);
            options.signal.addEventListener("abort", () => cloned.resolve(), {
              once: true,
            });
            await cloned.promise;
            if (action === "resume") await mkdir(skills);
          },
          sendClaude: async ({ prompt, skillRoots }) => {
            sent.push(prompt);
            roots.push(skillRoots);
            waiting.resolve(undefined);
            if (prompt === "steer") return { mode: "steered", sessionId };
            return {
              mode: "resumed",
              sessionId,
              interrupt: async () => done.resolve(),
              completion: done.promise.then(() => ({
                agentId: command.agent_id,
                success: true,
                report: "Done",
              })),
            };
          },
        },
      );
    try {
      expect(await send("resume")).toMatchObject({ delivery: "resumed" });
      const signal = await waiting.promise;
      expect(sent).toEqual([]);
      const steer = send("steer");
      if (action === "stop") {
        const result = await handleSubagentStopCommand(
          {
            type: "subagent_stop",
            runtime: command.runtime,
            request_id: randomUUID(),
            agent_id: command.agent_id,
          },
          parent,
        );
        expect(result.stopped).toBe(true);
        expect(signal?.aborted).toBe(true);
        expect(await steer).toMatchObject({ success: false });
        expect(sent).toEqual([]);
      } else {
        cloned.resolve();
        expect(await steer).toMatchObject({ delivery: "steered" });
        expect(sent).toEqual(["resume", "steer"]);
        expect(roots[0]).toContain(skills);
      }
    } finally {
      cloned.resolve();
      done.resolve();
      await Promise.all(
        [...backgroundTasks.values()].map((task) => task.completion),
      );
      await rm(directory, { recursive: true, force: true });
    }
  },
);
