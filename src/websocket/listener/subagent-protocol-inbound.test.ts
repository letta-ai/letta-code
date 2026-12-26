import { describe, expect, jest, mock, spyOn, test } from "bun:test";
import type { SubagentLaunchResult } from "@/types/subagent-protocol";
import { MAX_FORWARDED_SKILL_BYTES } from "@/utils/forwarded-skill-files";
import { handleLaunchSubagentCommand } from "./commands/subagents";
import { createRuntime } from "./lifecycle";
import { createConversationRuntime } from "./runtime";
import { isRuntimeStartCommand } from "./runtime-start-validation";
import {
  isLaunchSubagentCommand,
  isSubagentMessageCommand,
} from "./subagent-protocol-inbound";
import type { ConversationRuntime } from "./types";

const command = {
  type: "launch_subagent" as const,
  request_id: "launch-1",
  runtime: {
    agent_id: "agent-parent",
    conversation_id: "conv-parent",
    acting_user_id: "user-owner",
  },
  args: {
    subagent_type: "custom",
    conversation_id: "conv-child",
    description: "Child task",
    prompt: "Do the work",
    computer: "cloud",
  },
};

describe("launch_subagent protocol", () => {
  test.each([
    { request_id: "" },
    { args: { ...command.args, client_message_id: "" } },
    { args: { ...command.args, client_message_id: "  " } },
    { args: { ...command.args, client_message_id: 42 } },
    { args: { ...command.args, client_message_id: null } },
    { runtime: null },
    { runtime: { agent_id: null, conversation_id: "conv-parent" } },
    { runtime: { ...command.runtime, acting_user_id: 42 } },
    { args: null },
    { args: [] },
    { args: { ...command.args, prompt: "" } },
    { args: { ...command.args, computer: 3 } },
    { args: { ...command.args, reasoning_effort: 3 } },
    { args: { ...command.args, max_turns: 1.5 } },
    { args: { ...command.args, max_turns: -1 } },
    { args: { ...command.args, parentScope: { agentId: "someone-else" } } },
    { args: { ...command.args, command: "refresh" } },
    { tool_call_id: 1 },
    { notify: "self" },
    { args: { ...command.args, mcp: [] } },
    { args: { ...command.args, notifyCaller: true } },
    { args: { ...command.args, harness: "" } },
    { args: { ...command.args, harness: 3 } },
    { args: { ...command.args, subagent_type: "  " } },
    { args: { ...command.args, fork_context: "true" } },
    { args: { ...command.args, agent_type: "custom" } },
  ])("rejects malformed or injected launch fields %j", (fields) => {
    expect(isLaunchSubagentCommand({ ...command, ...fields })).toBe(false);
  });

  const workerLaunch = {
    ...command,
    notify: "caller",
    worker_persists_status: true,
  };

  test.each([
    { repositories: [`example/project@${"a".repeat(40)}`] },
    { sandbox_size: "large" },
  ])(
    "accepts cloud persistence options on a worker-owned launch %j",
    (cloud) => {
      expect(
        isLaunchSubagentCommand({ ...workerLaunch, cloud_persistence: cloud }),
      ).toBe(true);
    },
  );

  test.each([
    null,
    { repositories: ["example/project@main"] },
    { repositories: ["example/.."] },
    { sandbox_size: "small" },
    { wait_for_clones: true },
  ])("rejects malformed cloud persistence options %j", (cloud) => {
    expect(
      isLaunchSubagentCommand({ ...workerLaunch, cloud_persistence: cloud }),
    ).toBe(false);
  });

  test("rejects cloud persistence options without worker-owned persistence", () => {
    expect(
      isLaunchSubagentCommand({
        ...command,
        cloud_persistence: { sandbox_size: "large" },
      }),
    ).toBe(false);
  });
});

test("rejects unsafe and oversized skill files at the websocket boundary", () => {
  const launch = (path: string, data: string) => ({
    ...command,
    args: {
      harness: "codex",
      description: command.args.description,
      prompt: command.args.prompt,
      forwarded_skills: [{ path, data }],
    },
  });
  expect(isLaunchSubagentCommand(launch("guide/SKILL.md", "YQ=="))).toBe(true);
  for (const path of [
    "../SKILL.md",
    "guide/../../SKILL.md",
    "/guide/SKILL.md",
    "guide\\SKILL.md",
    "C:/guide/SKILL.md",
  ]) {
    expect(isLaunchSubagentCommand(launch(path, "YQ=="))).toBe(false);
  }
  expect(isLaunchSubagentCommand(launch("guide/SKILL.md", "%BAD"))).toBe(false);
  const oversized = Buffer.alloc(MAX_FORWARDED_SKILL_BYTES + 1).toString(
    "base64",
  );
  expect(isLaunchSubagentCommand(launch("guide/SKILL.md", oversized))).toBe(
    false,
  );
});

test("validates Letta worker skill files when starting a remote runtime", () => {
  const launch = (path: string, data: string) => ({
    type: "runtime_start",
    request_id: "start-worker",
    conversation_id: "conv-worker",
    forwarded_skills: [{ path, data }],
  });
  expect(isRuntimeStartCommand(launch("guide/SKILL.md", "YQ=="))).toBe(true);
  expect(isRuntimeStartCommand(launch("../SKILL.md", "YQ=="))).toBe(false);
  expect(isRuntimeStartCommand(launch("guide/SKILL.md", "%BAD"))).toBe(false);
  const oversized = Buffer.alloc(MAX_FORWARDED_SKILL_BYTES + 1).toString(
    "base64",
  );
  expect(isRuntimeStartCommand(launch("guide/SKILL.md", oversized))).toBe(
    false,
  );
});

describe("subagent control protocol", () => {
  const base = {
    request_id: "request-1",
    runtime: { agent_id: "agent-parent", conversation_id: "conv-parent" },
    agent_id: "claude_11111111-1111-4111-8111-111111111111",
  };

  test.each([
    { request_id: "" },
    { agent_id: "" },
    { runtime: { agent_id: "", conversation_id: "conv-parent" } },
    { message: "" },
    { tool_call_id: 42 },
    { persist_status: "true" },
    { worker_session_id: 42 },
    { worker_session_id: " " },
    { notify_parent_on_completion: "false" },
  ])("rejects invalid message commands %#", (override) => {
    expect(
      isSubagentMessageCommand({
        ...base,
        type: "subagent_message",
        message: "Continue",
        ...override,
      }),
    ).toBe(false);
  });
});

function launchParent() {
  return createConversationRuntime(
    createRuntime(),
    command.runtime.agent_id,
    command.runtime.conversation_id,
  );
}

test("launch reports the worker error without Promise.withResolvers", async () => {
  const parent = launchParent();
  const descriptor = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
  Reflect.deleteProperty(Promise, "withResolvers");
  try {
    const result = await handleLaunchSubagentCommand(
      { ...command, request_id: "launch-without-resolvers" },
      parent,
      undefined,
      async () => {
        throw new Error("Worker unavailable");
      },
    );
    expect(result).toMatchObject({
      type: "launch_subagent_response",
      request_id: "launch-without-resolvers",
      success: false,
      error: "Worker unavailable",
    });
  } finally {
    if (descriptor) Object.defineProperty(Promise, "withResolvers", descriptor);
  }
});

function failNextTimer() {
  const fail = Object.assign(() => {
    throw new Error("Timer unavailable");
  }, globalThis.setTimeout);
  return spyOn(globalThis, "setTimeout").mockImplementationOnce(fail);
}

test("a launch timer setup error returns a failure before starting the worker", async () => {
  const parent = launchParent();
  const input = { ...command, request_id: "launch-setup-error" };
  let started = false;
  const timer = failNextTimer();
  try {
    const result = await handleLaunchSubagentCommand(
      input,
      parent,
      undefined,
      async () => {
        started = true;
        throw new Error("Worker unavailable");
      },
    );
    expect(result).toMatchObject({
      type: "launch_subagent_response",
      request_id: input.request_id,
      success: false,
      error: "Timer unavailable",
    });
    expect(started).toBe(false);
  } finally {
    timer.mockRestore();
  }
});

test("a failure to schedule cache expiry leaves the launch request ID retryable", async () => {
  const input = { ...command, request_id: "launch-cleanup-error" };
  const parent = launchParent();
  const launch = async (): Promise<SubagentLaunchResult> => ({
    success: false,
    error: "Worker unavailable",
  });
  const first = handleLaunchSubagentCommand(input, parent, undefined, launch);
  const expiry = failNextTimer();
  try {
    expect(await first).toMatchObject({
      success: false,
      error: "Timer unavailable",
    });
  } finally {
    expiry.mockRestore();
  }
  expect(
    await handleLaunchSubagentCommand(input, parent, undefined, launch),
  ).toMatchObject({
    success: false,
    error: "Worker unavailable",
  });
});

test("launch duplicates share the pending and settled result", async () => {
  const parent = {
    agentId: command.runtime.agent_id,
    conversationId: command.runtime.conversation_id,
    listener: {
      bootWorkingDirectory: process.cwd(),
      workingDirectoryByConversation: new Map(),
    },
  } as ConversationRuntime;
  const pending = Promise.withResolvers<SubagentLaunchResult>();
  const launch = mock(() => pending.promise);

  const first = handleLaunchSubagentCommand(command, parent, undefined, launch);
  const duplicate = handleLaunchSubagentCommand(
    command,
    parent,
    undefined,
    launch,
  );
  pending.resolve({
    success: true,
    task_id: "worker-task",
    output_file: "/tmp/worker-output",
    agent_id: null,
    conversation_id: null,
  });

  const response = await first;
  expect(response.success).toBe(true);
  expect(await duplicate).toEqual(response);
  expect(
    await handleLaunchSubagentCommand(command, parent, undefined, launch),
  ).toEqual(response);
  expect(launch).toHaveBeenCalledTimes(1);
});

test.each(["before launch", "during launch"])(
  "can retry the same request ID after a connection aborts %s",
  async (when) => {
    const cancellation = new AbortController();
    const connections = new Map([
      ["first", { cancellation, options: {} }],
      ["retry", { cancellation: new AbortController(), options: {} }],
    ]);
    const parent = {
      agentId: command.runtime.agent_id,
      conversationId: command.runtime.conversation_id,
      listener: {
        connections,
        bootWorkingDirectory: process.cwd(),
        workingDirectoryByConversation: new Map(),
      },
    } as unknown as ConversationRuntime;
    const input = { ...command, request_id: `aborted-launch-${when}` };
    const launch = mock(
      async (): Promise<SubagentLaunchResult> => ({
        success: true,
        task_id: "worker-task",
        output_file: "/tmp/worker-output",
        agent_id: null,
        conversation_id: null,
      }),
    );
    const reason = new Error("Connection closed");
    const inFlight = when === "during launch";
    const pending = Promise.withResolvers<SubagentLaunchResult>();
    if (inFlight) launch.mockReturnValueOnce(pending.promise);
    else cancellation.abort(reason);

    const first = handleLaunchSubagentCommand(input, parent, "first", launch);
    const retry = handleLaunchSubagentCommand(input, parent, "retry", launch);
    if (inFlight) {
      cancellation.abort(reason);
      expect(launch).toHaveBeenCalledTimes(1);
      pending.reject(reason);
    }
    expect(await first).toMatchObject({
      success: false,
      error: reason.message,
    });
    expect(await retry).toMatchObject({ success: true });
    expect(launch).toHaveBeenCalledTimes(inFlight ? 2 : 1);
  },
);

test("repository launches can outlast the standard startup deadline", async () => {
  jest.useFakeTimers();
  try {
    const parent = {
      agentId: command.runtime.agent_id,
      conversationId: command.runtime.conversation_id,
      listener: {
        bootWorkingDirectory: process.cwd(),
        workingDirectoryByConversation: new Map(),
      },
    } as ConversationRuntime;
    const ready = Promise.withResolvers<SubagentLaunchResult>();
    const launch = () => ready.promise;
    const repositoryCommand = {
      ...command,
      args: { ...command.args, cloud_skill_repositories: ["project"] },
    };
    const standard = handleLaunchSubagentCommand(
      { ...command, request_id: "standard-deadline" },
      parent,
      undefined,
      launch,
    );
    const extended = handleLaunchSubagentCommand(
      { ...repositoryCommand, request_id: "clone-deadline" },
      parent,
      undefined,
      launch,
    );
    const stalled = handleLaunchSubagentCommand(
      { ...repositoryCommand, request_id: "stalled-clone" },
      parent,
      undefined,
      () => new Promise<never>(() => {}),
    );
    const explicit = handleLaunchSubagentCommand(
      { ...repositoryCommand, request_id: "explicit-deadline" },
      parent,
      undefined,
      launch,
      25_000,
    );
    jest.advanceTimersByTime(25_000);
    const timeout = { success: false, error: "Subagent launch timed out" };
    expect(await standard).toMatchObject(timeout);
    expect(await explicit).toMatchObject(timeout);
    jest.advanceTimersByTime(299_999);
    ready.resolve({
      success: true,
      task_id: "worker-task",
      output_file: "/tmp/worker-output",
      agent_id: null,
      conversation_id: null,
    });
    expect(await extended).toMatchObject({ success: true });
    jest.advanceTimersByTime(1);
    expect(await stalled).toMatchObject(timeout);
  } finally {
    jest.useRealTimers();
  }
});
