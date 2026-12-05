import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  clearAllSubagents,
  clearCompletedSubagents,
  completeSubagent,
  getSubagents,
  interruptActiveSubagents,
  interruptStopFailedSubagents,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state.js";
import { getBackend } from "@/backend";
import {
  backgroundTasks,
  createBackgroundOutputFile,
} from "@/tools/impl/process_manager";
import { buildBackgroundTaskAbortHook } from "@/tools/impl/task-abort-hook";
import { task_stop } from "@/tools/impl/task-stop";

function startRemoteTask(taskId: string, conversationId: string) {
  registerSubagent(
    `sub_${taskId}`,
    "general-purpose",
    "remote",
    undefined,
    true,
  );
  updateSubagent(`sub_${taskId}`, { conversationId });
  backgroundTasks.set(taskId, {
    description: "remote",
    subagentType: "general-purpose",
    subagentId: `sub_${taskId}`,
    status: "running",
    startTime: new Date(),
    outputFile: createBackgroundOutputFile(taskId),
    abortController: new AbortController(),
    completion: Promise.resolve(),
    remote: true,
  });
}

describe("TaskStop for remote subagents", () => {
  afterEach(() => {
    backgroundTasks.clear();
    clearAllSubagents();
  });

  test("does not claim success or lose the handle when Cloud returns a failed run", async () => {
    const cancel = spyOn(getBackend(), "cancelConversation").mockResolvedValue({
      "run-child": "cancelled",
      "run-still-active": "failed",
    });
    startRemoteTask("task_remote_partial", "conv-child");
    const task = backgroundTasks.get("task_remote_partial");

    expect(await task_stop({ task_id: "task_remote_partial" })).toEqual({
      killed: false,
      output: "Couldn't cancel the remote run: Cloud did not cancel every run",
    });
    expect(task?.abortController?.signal.aborted).toBe(false);
    expect(task?.status).toBe("running");
    cancel.mockRestore();
  });
});

function startRemoteExternalTask(taskId: string, completion: Promise<void>) {
  const agentId = "claude_22222222-2222-4222-8222-222222222222@device-1";
  registerSubagent(
    `sub_${taskId}`,
    "claude-code",
    "remote external",
    undefined,
    true,
    false,
    { agentId: "agent-parent", conversationId: "conv-parent" },
  );
  updateSubagent(`sub_${taskId}`, { agentId, status: "running" });
  const abortController = new AbortController();
  backgroundTasks.set(taskId, {
    description: "remote external",
    subagentType: "claude-code",
    subagentId: `sub_${taskId}`,
    status: "running",
    startTime: new Date(),
    outputFile: createBackgroundOutputFile(taskId),
    abortController,
    completion,
    runtimeScope: { agentId: "agent-parent", conversationId: "conv-parent" },
  });
  return abortController;
}

describe("TaskStop for remote external workers that never answer", () => {
  afterEach(() => {
    backgroundTasks.clear();
    clearAllSubagents();
  });

  test("returns when the stop request never settles", async () => {
    const abortController = startRemoteExternalTask(
      "task_stop_hangs",
      Promise.resolve(),
    );
    const result = await task_stop(
      { task_id: "task_stop_hangs" },
      {
        stopRemoteExternal: () => new Promise(() => {}),
        remoteStopTimeoutMs: 20,
      },
    );
    expect(result.killed).toBe(false);
    expect(result.output).toContain("did not answer");
    expect(result.output).toContain("may still be running");
    expect(abortController.signal.aborted).toBe(false);
    expect(backgroundTasks.get("task_stop_hangs")?.status).toBe("running");
  });
});

describe("Background task interrupt hook", () => {
  afterEach(() => {
    backgroundTasks.clear();
    clearAllSubagents();
  });

  test("aborts a local task locally when TaskStop cannot claim the kill", async () => {
    registerSubagent("sub_task_hook_local", "general-purpose", "local");
    updateSubagent("sub_task_hook_local", { conversationId: "conv-local" });
    const controller = new AbortController();
    backgroundTasks.set("task_hook_local", {
      description: "local",
      subagentType: "general-purpose",
      subagentId: "sub_task_hook_local",
      status: "failed",
      startTime: new Date(),
      outputFile: createBackgroundOutputFile("task_hook_local"),
      abortController: controller,
      completion: Promise.resolve(),
      remote: false,
    });

    buildBackgroundTaskAbortHook("task_hook_local", controller)();
    await Bun.sleep(20);

    expect(controller.signal.aborted).toBe(true);
  });

  test("restores the subagent row so a failed remote cancel stays retryable", async () => {
    const cancel = spyOn(getBackend(), "cancelConversation").mockResolvedValue({
      "run-child": "failed",
    });
    startRemoteTask("task_hook_retry", "conv-child");
    const controller = backgroundTasks.get("task_hook_retry")
      ?.abortController as AbortController;
    registerSubagentAbortHook(
      "sub_task_hook_retry",
      buildBackgroundTaskAbortHook("task_hook_retry", controller),
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(false);

    expect(
      getSubagents().find((a) => a.id === "sub_task_hook_retry")?.status,
    ).toBe("running");
    clearCompletedSubagents();
    expect(getSubagents().some((a) => a.id === "sub_task_hook_retry")).toBe(
      true,
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    expect(cancel).toHaveBeenCalledTimes(2);
    cancel.mockRestore();
  });

  test("keeps the retry row through a turn-start cleanup while the cancel is in flight", async () => {
    let resolveCancel!: (value: Record<string, string>) => void;
    const cancel = spyOn(getBackend(), "cancelConversation").mockImplementation(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    startRemoteTask("task_hook_race", "conv-child");
    const controller = backgroundTasks.get("task_hook_race")
      ?.abortController as AbortController;
    registerSubagentAbortHook(
      "sub_task_hook_race",
      buildBackgroundTaskAbortHook("task_hook_race", controller),
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    clearCompletedSubagents();
    expect(getSubagents().some((a) => a.id === "sub_task_hook_race")).toBe(
      true,
    );

    resolveCancel({ "run-child": "failed" });
    await Bun.sleep(20);
    expect(
      getSubagents().find((a) => a.id === "sub_task_hook_race")?.status,
    ).toBe("running");
    cancel.mockRestore();
  });

  test("does not resurrect a task that failed naturally while its cancel was in flight", async () => {
    let resolveCancel!: (value: Record<string, string>) => void;
    const cancel = spyOn(getBackend(), "cancelConversation").mockImplementation(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    startRemoteTask("task_hook_natural", "conv-child");
    const controller = backgroundTasks.get("task_hook_natural")
      ?.abortController as AbortController;
    registerSubagentAbortHook(
      "sub_task_hook_natural",
      buildBackgroundTaskAbortHook("task_hook_natural", controller),
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    const bgTask = backgroundTasks.get("task_hook_natural");
    bgTask!.status = "failed";
    completeSubagent("sub_task_hook_natural", {
      success: false,
      error: "natural failure",
    });

    resolveCancel({ "run-child": "failed" });
    await Bun.sleep(20);
    const row = getSubagents().find((a) => a.id === "sub_task_hook_natural");
    expect(row?.status).toBe("error");
    expect(row?.error).toBe("natural failure");
    expect(row?.cancelPending).toBeUndefined();
    clearCompletedSubagents();
    expect(getSubagents().some((a) => a.id === "sub_task_hook_natural")).toBe(
      false,
    );
    cancel.mockRestore();
  });

  test("a fresh interrupt supersedes the recorded stop failure", async () => {
    let resolveCancel!: (value: Record<string, string>) => void;
    const cancel = spyOn(getBackend(), "cancelConversation").mockImplementation(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    startRemoteTask("task_hook_supersede", "conv-child");
    const controller = backgroundTasks.get("task_hook_supersede")
      ?.abortController as AbortController;
    registerSubagentAbortHook(
      "sub_task_hook_supersede",
      buildBackgroundTaskAbortHook("task_hook_supersede", controller),
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    resolveCancel({ "run-child": "failed" });
    await Bun.sleep(20);
    expect(
      getSubagents().find((a) => a.id === "sub_task_hook_supersede")
        ?.stopFailed,
    ).toBe(true);

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    const retrying = getSubagents().find(
      (a) => a.id === "sub_task_hook_supersede",
    );
    expect(retrying?.status).toBe("error");
    expect(retrying?.cancelPending).toBe(true);
    expect(retrying?.stopFailed).toBeUndefined();
    cancel.mockRestore();
  });

  test("a natural failure during a retry records the natural outcome, never a stop", async () => {
    const resolvers = new Map<
      string,
      (value: Record<string, string>) => void
    >();
    const cancel = spyOn(getBackend(), "cancelConversation").mockImplementation(
      (conversationId: string) =>
        new Promise<Record<string, string>>((resolve) => {
          resolvers.set(conversationId, resolve);
        }),
    );
    startRemoteTask("task_hook_natural_fail", "conv-child");
    const controller = backgroundTasks.get("task_hook_natural_fail")
      ?.abortController as AbortController;
    registerSubagentAbortHook(
      "sub_task_hook_natural_fail",
      buildBackgroundTaskAbortHook("task_hook_natural_fail", controller),
    );

    interruptActiveSubagents("Interrupted by user");
    await Bun.sleep(20);
    resolvers.get("conv-child")?.({ "run-child": "failed" });
    await Bun.sleep(20);
    expect(
      getSubagents().find((a) => a.id === "sub_task_hook_natural_fail")
        ?.stopFailed,
    ).toBe(true);

    interruptStopFailedSubagents("Interrupted by user");
    await Bun.sleep(20);
    const bgTask = backgroundTasks.get("task_hook_natural_fail");
    if (bgTask) bgTask.status = "failed";
    resolvers.get("conv-child")?.({ "run-child": "failed" });
    await Bun.sleep(20);
    const settled = getSubagents().find(
      (a) => a.id === "sub_task_hook_natural_fail",
    );
    expect(settled?.stopOutcome).toEqual({ attempt: 2, kind: "natural" });
    expect(settled?.stopFailed).toBeUndefined();
    expect(settled?.cancelPending).toBeUndefined();
    expect(settled?.status).toBe("error");
    cancel.mockRestore();
  });
});
