import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import { task_stop } from "@/tools/impl/task-stop";
import { autoBackgroundClientTool } from "./client-tool-background";

const existingEntries = new Set<string>();
beforeEach(() => {
  existingEntries.clear();
  for (const id of backgroundProcesses.keys()) existingEntries.add(id);
});
afterEach(() => {
  for (const [id, entry] of backgroundProcesses) {
    if (existingEntries.has(id)) continue;
    clearBackgroundProcessCleanup(id);
    if (entry.outputFile) rmSync(entry.outputFile, { force: true });
    backgroundProcesses.delete(id);
  }
});
type Result = { status: "success" | "error"; toolReturn: string };
function deferred() {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const scope = { agentId: "agent-test", conversationId: "conv-test" };

function backgroundEntry(receipt: { toolReturn: unknown }) {
  const id = String(receipt.toolReturn).match(/task ID: (\S+)/)?.[1];
  const entry = id ? backgroundProcesses.get(id) : undefined;
  if (!id || !entry) throw new Error("Missing returned background task");
  return [id, entry] as const;
}

describe("client tool foreground budget", () => {
  test("a stuck TaskStop yields once and delivers its late result", async () => {
    const operation = deferred();
    const notifications: unknown[] = [];
    const receipt = await autoBackgroundClientTool(
      "TaskStop",
      operation.promise,
      {
        yieldMs: 5,
        runtimeScope: scope,
        enqueue: (message) => notifications.push(message),
      },
    );
    expect(receipt.status).toBe("success");
    expect(notifications).toHaveLength(0);
    const [, entry] = backgroundEntry(receipt);
    expect(entry?.status).toBe("running");
    expect(readFileSync(entry?.outputFile as string, "utf8")).toBe("");
    operation.resolve({ status: "success", toolReturn: "stopped" });
    await Bun.sleep(0);
    expect(notifications).toHaveLength(1);
    expect(entry?.status).toBe("completed");
    expect(readFileSync(entry?.outputFile as string, "utf8")).toContain(
      "stopped",
    );
    expect(notifications[0]).toMatchObject({
      ...scope,
      kind: "task_notification",
    });
    expect((notifications[0] as { text: string }).text).toContain("stopped");
  });

  test("a background call survives turn abort until TaskStop stops it", async () => {
    const notifications: unknown[] = [];
    const turn = new AbortController();
    let backgroundFile: string | undefined;
    let signal!: AbortSignal;
    let progress!: (chunk: string, stream: "stdout" | "stderr") => void;
    const receipt = await autoBackgroundClientTool(
      "Grep",
      (callSignal, onOutput) => {
        signal = callSignal;
        progress = onOutput;
        return new Promise<Result>((resolve) => {
          signal.addEventListener("abort", () =>
            resolve({ status: "error", toolReturn: "aborted" }),
          );
        });
      },
      {
        yieldMs: 1,
        signal: turn.signal,
        onBackground: (file) => {
          backgroundFile = file;
        },
        runtimeScope: scope,
        enqueue: (message) => notifications.push(message),
      },
    );
    const [id, entry] = backgroundEntry(receipt);
    turn.abort();
    expect(signal.aborted).toBe(false);
    expect(backgroundFile).toBe(entry.outputFile);
    progress("searching\n", "stdout");
    expect(readFileSync(entry.outputFile as string, "utf8")).toContain(
      "searching",
    );
    expect(await task_stop({ task_id: id })).toEqual({
      killed: true,
      output: "Stopped",
    });
    expect(signal.aborted).toBe(true);
    await Bun.sleep(0);
    expect(entry.status).toBe("failed");
    expect(backgroundProcesses.get(id)).toBe(entry);
    expect(readFileSync(entry.outputFile as string, "utf8")).toContain(
      "aborted",
    );
    expect(notifications).toHaveLength(0);
  });

  test.each([false, true])(
    "abort preserves a built-in's result (notification delivery %s)",
    async (connected) => {
      const operation = deferred();
      const controller = new AbortController();
      const notifications: unknown[] = [];
      let finished = false;
      const pending = autoBackgroundClientTool("Grep", operation.promise, {
        yieldMs: 5,
        signal: controller.signal,
        ...(connected
          ? {
              runtimeScope: scope,
              enqueue: (message: unknown) => notifications.push(message),
            }
          : {}),
      }).then((result) => {
        finished = true;
        return result;
      });
      controller.abort();
      await Bun.sleep(10);
      expect(finished).toBe(false);
      operation.resolve({
        status: "error",
        toolReturn: "cancelled by implementation",
      });
      expect(await pending).toEqual({
        status: "error",
        toolReturn: "cancelled by implementation",
      });
      expect(notifications).toHaveLength(0);
    },
  );
});
