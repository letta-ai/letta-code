import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import { autoBackgroundExternalTool } from "./external-tool-background";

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
const scope = {
  agentId: "agent-1",
  conversationId: "conv-1",
  actingUserId: "user-1",
};
const listenerTool = { autoBackground: true };

describe("external tool auto-backgrounding", () => {
  test("yields one handle and notifies the original conversation on late success", async () => {
    let complete!: (result: { status: "success"; toolReturn: string }) => void;
    let calls = 0;
    const notifications: Array<{
      text: string;
      agentId?: string;
      conversationId?: string;
      actingUserId?: string | null;
    }> = [];
    const operation = new Promise<{ status: "success"; toolReturn: string }>(
      (resolve) => {
        calls += 1;
        complete = resolve;
      },
    );
    const result = await autoBackgroundExternalTool(
      "reply",
      listenerTool,
      operation,
      {
        yieldMs: 10,
        runtimeScope: scope,
        enqueue: (message) => notifications.push(message),
      },
    );
    expect(result.status).toBe("success");
    expect(result.toolReturn).toContain("external_");
    expect(calls).toBe(1);
    complete({ status: "success", toolReturn: '{"messageId":"123.45"}' });
    await Bun.sleep(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      agentId: "agent-1",
      conversationId: "conv-1",
      actingUserId: "user-1",
    });
    expect(notifications[0]?.text).toContain("messageId");
    expect(notifications[0]?.text).toContain("123.45");
    expect(notifications[0]?.text).not.toContain("Full transcript available");
  });

  test("preserves explicit actor suppression on late completion", async () => {
    let complete!: (result: { status: "success"; toolReturn: string }) => void;
    const operation = new Promise<{ status: "success"; toolReturn: string }>(
      (resolve) => {
        complete = resolve;
      },
    );
    const notifications: Array<{ actingUserId?: string | null }> = [];
    await autoBackgroundExternalTool("reply", listenerTool, operation, {
      yieldMs: 0,
      runtimeScope: {
        ...scope,
        suppressActingUserFallback: true,
      },
      enqueue: (message) => notifications.push(message),
    });
    complete({ status: "success", toolReturn: "done" });
    await Bun.sleep(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.actingUserId).toBeNull();
  });

  test("keeps tool_end mod results inline for redaction before delivery", async () => {
    const notifications: unknown[] = [];
    const result = await autoBackgroundExternalTool(
      "lookup",
      listenerTool,
      Bun.sleep(20).then(() => ({
        status: "success" as const,
        toolReturn: "private input",
      })),
      {
        yieldMs: 10,
        scope,
        canBackground: false,
        enqueue: (message) => notifications.push(message),
      },
    );
    expect(result.toolReturn).toBe("private input");
    expect(notifications).toEqual([]);
  });

  test("marks disconnect after a write as an unknown outcome", async () => {
    let fail!: (result: { status: "error"; toolReturn: string }) => void;
    const notifications: Array<{ text: string }> = [];
    const operation = new Promise<{ status: "error"; toolReturn: string }>(
      (resolve) => {
        fail = resolve;
      },
    );
    await autoBackgroundExternalTool("reply", listenerTool, operation, {
      yieldMs: 10,
      scope,
      enqueue: (message) => notifications.push(message),
    });
    fail({
      status: "error",
      toolReturn: "External tool execution error: Listener connection closed",
    });
    await Bun.sleep(0);
    expect(notifications[0]?.text).toContain("outcome is unknown");
    expect(notifications[0]?.text).toContain("before retrying a write");
    expect(notifications[0]?.text).toContain("<result>Tool execution error:");
  });

  test("drops a detached completion after its listener scope is invalidated", async () => {
    let complete!: (result: { status: "success"; toolReturn: string }) => void;
    let valid = true;
    const notifications: Array<{ text: string }> = [];
    const operation = new Promise<{ status: "success"; toolReturn: string }>(
      (resolve) => {
        complete = resolve;
      },
    );
    const receipt = await autoBackgroundExternalTool(
      "reply",
      listenerTool,
      operation,
      {
        yieldMs: 10,
        scope,
        enqueue: (message) => notifications.push(message),
        shouldEnqueue: () => valid,
      },
    );
    expect(receipt.toolReturn).toContain("external_");

    valid = false;
    complete({ status: "success", toolReturn: "stale result" });
    await Bun.sleep(0);
    expect(notifications).toEqual([]);
  });
});

describe("external tool cancel racing (turn abort signal)", () => {
  test("backgroundable tool aborted inside the foreground window unwinds the wait", async () => {
    const controller = new AbortController();
    const notifications: unknown[] = [];
    const operation = new Promise<{ status: "success"; toolReturn: string }>(
      () => {},
    );
    const resultPromise = autoBackgroundExternalTool(
      "slow_remote",
      listenerTool,
      operation,
      {
        yieldMs: 10_000,
        runtimeScope: scope,
        enqueue: (message) => notifications.push(message),
        signal: controller.signal,
      },
    );
    await Bun.sleep(10);
    controller.abort();
    const result = await resultPromise;
    expect(result.status).toBe("error");
    expect(String(result.toolReturn)).toContain("interrupted by user");
    expect(notifications).toEqual([]);
  });

  test("backgroundable tool that already yielded ignores a later abort", async () => {
    const controller = new AbortController();
    let settleOperation!: () => void;
    const notifications: Array<{ text: string }> = [];
    const operation = new Promise<{ status: "success"; toolReturn: string }>(
      (resolve) => {
        settleOperation = () =>
          resolve({ status: "success", toolReturn: "real result" });
      },
    );
    const receipt = await autoBackgroundExternalTool(
      "slow_remote",
      listenerTool,
      operation,
      {
        yieldMs: 10,
        runtimeScope: scope,
        enqueue: (message) => notifications.push(message),
        signal: controller.signal,
      },
    );
    expect(receipt.status).toBe("success");
    expect(String(receipt.toolReturn)).toContain("external_");

    controller.abort();
    settleOperation();
    await Bun.sleep(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.text).toContain("real result");
  });
});
