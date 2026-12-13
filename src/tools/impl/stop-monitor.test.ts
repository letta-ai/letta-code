import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import type { MonitorStopCommand } from "@/types/task-control-protocol";
import {
  clearPendingMessages,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { monitor } from "./monitor";
import {
  type BackgroundProcess,
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "./process_manager";
import { stopConversationBackground } from "./stop-conversation-background";
import { stopMonitor } from "./stop-monitor";

let dir: string;
let previousBackendMode = resolveBackendMode();
let notices: import("@/utils/message-queue-bridge").QueuedMessage[];
const scope = {
  agent_id: "agent-a",
  conversation_id: "conv-a",
  acting_user_id: "user-a",
};
function command(processId: string, runtime = scope): MonitorStopCommand {
  return {
    type: "monitor_stop",
    request_id: "req-1",
    runtime,
    process_id: processId,
  };
}
function fakeMonitor(
  id: string,
  kill: () => void = () => undefined,
): BackgroundProcess {
  const process: BackgroundProcess = {
    kind: "monitor",
    description: "CI results",
    process: { kill },
    command: "sleep 60",
    stdout: [],
    stderr: [],
    status: "running",
    exitCode: null,
    runtimeScope: { agentId: "agent-a", conversationId: "conv-a" },
  };
  backgroundProcesses.set(id, process);
  return process;
}
beforeEach(() => {
  previousBackendMode = resolveBackendMode();
  setConfiguredBackendMode("local");
  dir = mkdtempSync(join(tmpdir(), "monitor-cancel-test-"));
  notices = [];
  clearPendingMessages();
  setMessageQueueAdder((message) => notices.push(message));
});
afterEach(() => {
  setConfiguredBackendMode(previousBackendMode);
  for (const [id, process] of backgroundProcesses) {
    process.completionNotificationSuppressed = true;
    try {
      process.process.kill("SIGKILL");
    } catch {}
    clearBackgroundProcessCleanup(id);
  }
  backgroundProcesses.clear();
  setMessageQueueAdder(null);
  clearPendingMessages();
  rmSync(dir, { recursive: true, force: true });
});

describe("stopMonitor", () => {
  test("concurrent stop requests enqueue only one notification", async () => {
    let killed = 0;
    fakeMonitor("monitor-double", () => {
      killed++;
    });
    const responses = await Promise.all([
      stopMonitor(command("monitor-double")),
      stopMonitor({ ...command("monitor-double"), request_id: "req-2" }),
    ]);
    expect(responses.every((response) => response.success)).toBe(true);
    expect(responses.filter((response) => response.stopped)).toHaveLength(1);
    expect(killed).toBe(1);
    expect(notices).toHaveLength(1);
  });

  test("stops a real command source and suppresses its ordinary completion", async () => {
    const notices: string[] = [];
    setMessageQueueAdder((message) => notices.push(message.text));
    const file = join(dir, "child.js");
    writeFileSync(file, "setInterval(() => {}, 1000)");
    const result = await monitor({
      description: "Command events",
      persistent: true,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`,
      parentScope: {
        agentId: scope.agent_id,
        conversationId: scope.conversation_id,
      },
    });
    expect(await stopMonitor(command(result.taskId))).toMatchObject({
      success: true,
      stopped: true,
    });
    await Bun.sleep(50);
    expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("The user cancelled this Monitor.");
  });

  test("stopConversationBackground persists stopped monitor state with notifications suppressed", async () => {
    let persisted = false;
    const proc = fakeMonitor("monitor-persist");
    proc.persistState = async () => {
      await Bun.sleep(10);
      persisted = true;
    };
    await stopConversationBackground({
      agentId: "agent-a",
      conversationId: "conv-a",
    });
    expect(proc.completionNotificationSuppressed).toBe(true);
    expect(proc.status).toBe("failed");
    expect(persisted).toBe(true);
    expect(notices).toHaveLength(0);
  });
});
