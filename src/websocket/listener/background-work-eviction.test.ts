import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearSubagentsByIds,
  completeSubagent,
  registerSubagent,
} from "@/agent/subagent-state";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { MANAGED_CLOUD_RUNTIME_ENV } from "@/managed-cloud-runtime";
import { bash } from "@/tools/impl/bash";
import { exec_command } from "@/tools/impl/exec-command";
import { monitor } from "@/tools/impl/monitor";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import { stopConversationBackground } from "@/tools/impl/stop-conversation-background";
import {
  addToMessageQueue,
  clearPendingMessages,
} from "@/utils/message-queue-bridge";
import { closeListenerConnection, openListenerConnection } from "./connection";
import { emitInitialConnectionState } from "./connection-state-sync";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime, stopRuntime } from "./lifecycle";
import {
  clearProcessServices,
  installProcessEventRouting,
} from "./process-services";
import { getConversationRuntimeKey, setActiveRuntime } from "./runtime";
import type { LocalTransport } from "./transport";
import type { StartListenerOptions } from "./types";

const AGENT_ID = "agent-bg-evict";
const CONVERSATION_ID = "conv-bg-evict";

class MockTransport implements LocalTransport {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

const options: StartListenerOptions = {
  connectionId: "conn-bg-evict",
  wsUrl: "ws://test",
  deviceId: "device-bg-evict",
  connectionName: "test",
  onConnected() {},
  onDisconnected() {},
  onError() {},
};

const isWindows = process.platform === "win32";
const SHELL_TEST_TIMEOUT_MS = isWindows ? 25_000 : 15_000;

async function waitFor(condition: () => boolean, label: string) {
  const deadline = Date.now() + (isWindows ? 15_000 : 5_000);
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${label}`);
    await Bun.sleep(10);
  }
}

function reportedProcessIds(transport: MockTransport): string[] {
  return transport.sent
    .map((frame) => JSON.parse(frame))
    .filter(
      (message) =>
        message.type === "update_device_status" &&
        message.runtime?.conversation_id === CONVERSATION_ID,
    )
    .flatMap((message) =>
      (message.device_status.background_processes ?? []).map(
        (process: { process_id: string }) => process.process_id,
      ),
    );
}

let fixtureDir: string | undefined;
let previousBackendMode = resolveBackendMode();
let previousManagedCloud: string | undefined;

beforeEach(() => {
  clearPendingMessages();
  previousBackendMode = resolveBackendMode();
  setConfiguredBackendMode("local");
  previousManagedCloud = process.env[MANAGED_CLOUD_RUNTIME_ENV];
  delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
});

afterEach(() => {
  setConfiguredBackendMode(previousBackendMode);
  if (previousManagedCloud === undefined) {
    delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
  } else {
    process.env[MANAGED_CLOUD_RUNTIME_ENV] = previousManagedCloud;
  }
  for (const proc of backgroundProcesses.values()) {
    try {
      proc.process.kill("SIGTERM");
    } catch {}
  }
  backgroundProcesses.clear();
  clearPendingMessages();
  setActiveRuntime(null);
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  fixtureDir = undefined;
});

const scope = { agentId: AGENT_ID, conversationId: CONVERSATION_ID };

async function launchBackgroundWork(
  kind: "bash" | "monitor",
  script: string,
  parentScope = scope,
) {
  const command = `"${process.execPath}" "${script}"`;
  if (kind === "monitor") {
    return (await monitor({ command, description: "wait", parentScope }))
      .taskId;
  }
  const result = await bash({
    command,
    run_in_background: true,
    parentScope,
  });
  return result.content[0]?.text.match(/bash_\d+/)?.[0];
}

test.each([
  ["bash", AGENT_ID],
  ["monitor", AGENT_ID],
  ["bash", null],
  ["monitor", null],
] as const)(
  "a conversation with running %s (agent %s) stays held and is re-reported on reconnect",
  async (kind, agentId) => {
    const { script, releaseFile } = writeWaitScript();

    const listener = createRuntime();
    setActiveRuntime(listener);
    const runtimeKey = getConversationRuntimeKey(agentId, CONVERSATION_ID);
    let taskId: string | undefined;
    let turns = 0;
    installProcessEventRouting({
      runtime: listener,
      processTransport: new MockTransport(),
      opts: options,
      processQueuedTurn: async () => {
        turns += 1;
        if (turns > 1) return;
        taskId = await launchBackgroundWork(kind, script, {
          agentId: agentId ?? CONVERSATION_ID,
          conversationId: CONVERSATION_ID,
        });
      },
    });

    try {
      const runtime = getOrCreateScopedRuntime(
        listener,
        agentId,
        CONVERSATION_ID,
      );
      addToMessageQueue({
        kind: "task_notification",
        text: "<task-notification>start</task-notification>",
        agentId: agentId ?? CONVERSATION_ID,
        conversationId: CONVERSATION_ID,
      });
      await waitFor(() => turns === 1 && taskId !== undefined, "first turn");
      await waitFor(
        () => !runtime.queuePumpActive && !runtime.queuePumpScheduled,
        "queue pump to finish",
      );

      expect(listener.conversationRuntimes.get(runtimeKey)).toBe(runtime);
      expect(listener.lastEmittedStatus).toBe("processing");

      const transport = new MockTransport();
      const connection = openListenerConnection({
        runtime: listener,
        connectionId: "conn-bg-evict-2",
        writer: transport,
        options: { ...options, connectionId: "conn-bg-evict-2" },
      });
      expect(
        await emitInitialConnectionState(listener, connection, transport, {
          refreshGitContext: async () => {},
        }),
      ).toBe(true);
      expect(reportedProcessIds(transport)).toContain(taskId as string);
      if (kind === "monitor") {
        expect(transport.sent.map((frame) => JSON.parse(frame))).toContainEqual(
          expect.objectContaining({
            type: "update_device_status",
            device_status: expect.objectContaining({
              active_non_persistent_monitor_count: 1,
            }),
          }),
        );
      }
      closeListenerConnection(listener, "conn-bg-evict-2");

      writeFileSync(releaseFile, "");
      await waitFor(() => turns === 2, "notification turn");
      await waitFor(
        () => !listener.conversationRuntimes.has(runtimeKey),
        "conversation eviction",
      );
      expect(listener.lastEmittedStatus).toBe("idle");
    } finally {
      clearProcessServices(listener);
    }
  },
  SHELL_TEST_TIMEOUT_MS,
);

function writeWaitScript(): { script: string; releaseFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "bg-evict-"));
  fixtureDir = dir;
  const releaseFile = join(dir, "release");
  const script = join(dir, "wait.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releaseFile)})) process.exit(0);
}, 20);`,
  );
  return { script, releaseFile };
}

async function holdConversationWithExecSession(script: string) {
  const listener = createRuntime();
  setActiveRuntime(listener);
  const runtimeKey = getConversationRuntimeKey(AGENT_ID, CONVERSATION_ID);
  let turnDone = false;
  installProcessEventRouting({
    runtime: listener,
    processTransport: new MockTransport(),
    opts: options,
    processQueuedTurn: async () => {
      if (turnDone) return;
      await exec_command({
        cmd: `"${process.execPath}" "${script}"`,
        yield_time_ms: 250,
        parentScope: { agentId: AGENT_ID, conversationId: CONVERSATION_ID },
      });
      turnDone = true;
    },
  });
  const runtime = getOrCreateScopedRuntime(listener, AGENT_ID, CONVERSATION_ID);
  addToMessageQueue({
    kind: "task_notification",
    text: "<task-notification>start</task-notification>",
    agentId: AGENT_ID,
    conversationId: CONVERSATION_ID,
  });
  await waitFor(() => turnDone, "exec turn");
  await waitFor(
    () => !runtime.queuePumpActive && !runtime.queuePumpScheduled,
    "queue pump to finish",
  );
  const sessionId = [...backgroundProcesses.entries()].find(
    ([, proc]) =>
      proc.runtimeScope?.conversationId === CONVERSATION_ID &&
      proc.status === "running",
  )?.[0];
  expect(sessionId).toBeDefined();
  expect(listener.conversationRuntimes.get(runtimeKey)).toBe(runtime);
  return { listener, runtimeKey, sessionId: sessionId as string };
}

test(
  "an exec_command session that exits with its notification suppressed releases its held conversation",
  async () => {
    const { script } = writeWaitScript();
    const { listener, runtimeKey, sessionId } =
      await holdConversationWithExecSession(script);
    try {
      const proc = backgroundProcesses.get(sessionId);
      if (!proc) throw new Error("exec session missing");
      await stopConversationBackground({
        agentId: AGENT_ID,
        conversationId: CONVERSATION_ID,
      });
      await waitFor(() => proc.status !== "running", "session exit");
      await waitFor(
        () => !listener.conversationRuntimes.has(runtimeKey),
        "conversation eviction",
      );
    } finally {
      clearProcessServices(listener);
    }
  },
  SHELL_TEST_TIMEOUT_MS,
);

test("retiring a listener prevents its finite monitor from enqueueing in a replacement", async () => {
  const { script, releaseFile } = writeWaitScript();
  const previous = createRuntime();
  setActiveRuntime(previous);
  getOrCreateScopedRuntime(previous, AGENT_ID, CONVERSATION_ID);
  installProcessEventRouting({
    runtime: previous,
    processTransport: new MockTransport(),
    opts: options,
    processQueuedTurn: async () => {},
  });
  const taskId = await launchBackgroundWork("monitor", script);
  const process = backgroundProcesses.get(taskId as string);
  const completion = process?.completion;
  expect(completion).toBeDefined();

  stopRuntime(previous, true);
  const replacement = createRuntime();
  setActiveRuntime(replacement);
  const target = getOrCreateScopedRuntime(
    replacement,
    AGENT_ID,
    CONVERSATION_ID,
  );
  target.turnLifecycle.startCommand();
  installProcessEventRouting({
    runtime: replacement,
    processTransport: new MockTransport(),
    opts: options,
    processQueuedTurn: async () => {},
  });
  try {
    writeFileSync(releaseFile, "");
    await completion?.catch(() => {});
    expect(target.queueRuntime.length).toBe(0);
    expect(process?.status).toBe("failed");
  } finally {
    stopRuntime(replacement, true);
  }
}, 15_000);

test("listener stays processing until the last background worker finishes without a resident turn", () => {
  const listener = createRuntime();
  const statuses: string[] = [];
  const ids = ["bg-one", "bg-two"];
  installProcessEventRouting({
    runtime: listener,
    processTransport: new MockTransport(),
    opts: {
      ...options,
      onStatusChange: (status) => {
        statuses.push(status);
      },
    },
    processQueuedTurn: async () => {},
  });
  try {
    for (const id of ids)
      registerSubagent(id, "Agent", "work", undefined, true, false, {
        agentId: AGENT_ID,
        conversationId: CONVERSATION_ID,
      });
    completeSubagent("bg-one", { success: true });
    expect(statuses).toEqual(["processing"]);
    completeSubagent("bg-two", { success: false });
    expect(statuses).toEqual(["processing", "idle"]);
  } finally {
    clearProcessServices(listener);
    clearSubagentsByIds(ids);
  }
});
