import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { monitor, stopMonitorsForProcessExit } from "./monitor";
import { MONITOR_EVENT_BUFFER_CHARS } from "./monitor-event-stream";
import { backgroundProcesses } from "./process_manager";
import { task_stop } from "./task-stop";

const isWindows = process.platform === "win32";
const TEST_TIMEOUT_MS = isWindows ? 25_000 : 5_000;

async function waitFor(
  predicate: () => boolean,
  timeoutMs = isWindows ? 15_000 : 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for monitor state");
    }
    await Bun.sleep(10);
  }
}

function outputFileOf(result: Awaited<ReturnType<typeof monitor>>): string {
  const outputFile = result.content[0]?.text.match(/^Output file: (.+)$/m)?.[1];
  if (!outputFile) throw new Error("Monitor result omitted its output file");
  return outputFile;
}

describe("Monitor", () => {
  let previousBackendMode = resolveBackendMode();
  let scratchpad: string;
  let previousScratchpad: string | undefined;
  let previousManagedCloud: string | undefined;
  let queuedMessages: QueuedMessage[];
  let childScriptIndex: number;

  function quoteCommandArgument(value: string): string {
    return isWindows
      ? `"${value.replaceAll('"', '""')}"`
      : JSON.stringify(value);
  }

  function nodeCommand(script: string): string {
    const scriptPath = join(scratchpad, `monitor-child-${childScriptIndex}.js`);
    childScriptIndex += 1;
    writeFileSync(scriptPath, script);
    return `${quoteCommandArgument(process.execPath)} ${quoteCommandArgument(scriptPath)}`;
  }

  beforeEach(() => {
    previousBackendMode = resolveBackendMode();
    setConfiguredBackendMode("local");
    previousManagedCloud = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    previousScratchpad = process.env.LETTA_SCRATCHPAD;
    scratchpad = mkdtempSync(join(tmpdir(), "monitor-test-"));
    process.env.LETTA_SCRATCHPAD = scratchpad;
    queuedMessages = [];
    childScriptIndex = 0;
    clearPendingMessages();
    setMessageQueueAdder((message) => queuedMessages.push(message));
  });

  afterEach(() => {
    setConfiguredBackendMode(previousBackendMode);
    if (previousManagedCloud === undefined) {
      delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    } else {
      process.env.LETTA_MANAGED_CLOUD_RUNTIME = previousManagedCloud;
    }
    for (const processState of backgroundProcesses.values()) {
      processState.completionNotificationSuppressed = true;
      try {
        processState.process.kill("SIGKILL");
      } catch {}
    }
    backgroundProcesses.clear();
    setMessageQueueAdder(null);
    clearPendingMessages();
    if (previousScratchpad === undefined) {
      delete process.env.LETTA_SCRATCHPAD;
    } else {
      process.env.LETTA_SCRATCHPAD = previousScratchpad;
    }
    rmSync(scratchpad, { recursive: true, force: true });
  });

  test("validates source, timeout, and WebSocket inputs", async () => {
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 999,
        persistent: false,
        command: "echo hi",
      }),
    ).rejects.toThrow("timeout_ms");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        command: "echo hi",
        ws: { url: "wss://example.com" },
      }),
    ).rejects.toThrow("exactly one");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: { url: "https://example.com" },
      }),
    ).rejects.toThrow("ASCII ws:// or wss://");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: { url: "wss://example.com/a b" },
      }),
    ).rejects.toThrow("ASCII ws:// or wss://");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: {
          url: "wss://example.com",
          protocols: ["events", "events"],
        },
      }),
    ).rejects.toThrow("unique");
    await expect(
      monitor({
        description: "invalid",
        command: "printf 'ok'\rprintf 'hidden'",
      }),
    ).rejects.toThrow("control characters");
  });

  test("a pending tool-start handler cannot launch a monitor after interruption", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Monitor"],
      {
        modEvents: {
          async emit(name) {
            if (name === "tool_start") {
              entered.resolve();
              await release.promise;
            }
            return { diagnostics: [], handlerCount: 1, name, results: [] };
          },
        },
      },
    );
    const size = backgroundProcesses.size;
    try {
      const execution = executeTool(
        "Monitor",
        {
          description: "Delayed startup",
          command: nodeCommand("setInterval(() => {}, 1000)"),
          persistent: true,
        },
        { toolContextId: prepared.contextId, signal: controller.signal },
      );
      await entered.promise;
      controller.abort();
      release.resolve();
      expect((await execution).status).toBe("error");
      expect(backgroundProcesses.size).toBe(size);
      expect(queuedMessages).toEqual([]);
    } finally {
      release.resolve();
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test(
    "preserves explicit actor suppression for delayed events",
    async () => {
      const result = await runWithRuntimeContext(
        {
          actingUserId: "ambient-user",
          suppressActingUserFallback: true,
        },
        () =>
          monitor({
            description: "Suppressed owner",
            command: nodeCommand('console.log("suppressed event")'),
            timeout_ms: 5000,
            parentScope: {
              agentId: "agent-suppressed",
              conversationId: "conv-suppressed",
            },
          }),
      );
      await waitFor(() => queuedMessages.length > 0);
      expect(result.taskId).toMatch(/^monitor_/);
      expect(
        queuedMessages.every((message) => message.actingUserId === null),
      ).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "redacts split invocation secrets from notifications and stored output",
    async () => {
      const secret = "he$$o";
      const result = await monitor({
        description: "secret output",
        timeout_ms: 5000,
        persistent: false,
        command: nodeCommand(
          "const value = process.env.PASSWORD ?? ''; process.stdout.write(value.slice(0, 2)); setTimeout(() => process.stdout.write(value.slice(2) + '\\n'), 25)",
        ),
        secretEnv: { PASSWORD: secret },
      });

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );
      const eventText = queuedMessages
        .map((message) => message.text)
        .join("\n");
      expect(eventText).toContain("PASSWORD=&lt;REDACTED&gt;");
      expect(eventText).not.toContain(secret);

      const output = readFileSync(outputFileOf(result), "utf8");
      expect(output).toContain("PASSWORD=<REDACTED>");
      expect(output).not.toContain(secret);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "persistent command monitors can be stopped with TaskStop",
    async () => {
      const result = await monitor({
        description: "long process",
        timeout_ms: 1000,
        persistent: true,
        command: nodeCommand(
          'process.stdout.write("pending\\n"); setInterval(() => {}, 1000)',
        ),
      });

      expect(result).toMatchObject({
        timeoutMs: 0,
        persistent: true,
      });
      await waitFor(() =>
        readFileSync(outputFileOf(result), "utf8").includes("pending"),
      );
      expect(await task_stop({ task_id: result.taskId })).toEqual({
        killed: true,
      });
      expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
      expect(readFileSync(outputFileOf(result), "utf8")).toContain("pending");
      await Bun.sleep(250);
      expect(
        queuedMessages.some((message) => message.text.includes("<event>")),
      ).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "delivers a local MCP event to the conversation and resumes polling after TaskStop",
    async () => {
      const transcript = join(scratchpad, "mcp-wire.jsonl");
      const argsFile = join(scratchpad, "mcp-event-args.json");
      const agentId = "agent-mcp-events";
      const conversationId = "conv-mcp-events";
      const cli = fileURLToPath(new URL("../../index.ts", import.meta.url));
      const fixture = fileURLToPath(
        new URL("../../fixtures/mcp-events-server.mjs", import.meta.url),
      );
      writeFileSync(
        join(scratchpad, "settings.json"),
        JSON.stringify({
          agents: [
            {
              agentId,
              mcpServers: [
                {
                  name: "example",
                  command: process.execPath,
                  args: [fixture, transcript],
                },
              ],
            },
          ],
        }),
      );
      writeFileSync(argsFile, JSON.stringify({ project: "example" }));

      const startWatch = () =>
        monitor({
          description: "Watch fixture issue events",
          command: [
            process.execPath,
            cli,
            "mcp",
            "watch",
            "example",
            "issue.created",
            "--args-file",
            argsFile,
            "--agent",
            agentId,
          ]
            .map(quoteCommandArgument)
            .join(" "),
          variableEnv: {
            LETTA_CONFIG_DIR: scratchpad,
            LETTA_BASE_URL: "https://api.letta.com",
            LETTA_LOCAL_BACKEND_EXPERIMENTAL: "0",
          },
          persistent: true,
          parentScope: { agentId, conversationId },
        });

      const run = await startWatch();
      await waitFor(
        () =>
          queuedMessages.some((message) => message.text.includes("issue-1")) ||
          backgroundProcesses.get(run.taskId)?.status !== "running",
        8000,
      );
      expect(readFileSync(outputFileOf(run), "utf8")).toContain("issue-1");
      const notification = queuedMessages.find((message) =>
        message.text.includes("issue-1"),
      );
      expect(notification).toMatchObject({
        kind: "task_notification",
        agentId,
        conversationId,
      });
      expect(notification?.text).toContain("&lt;system-reminder&gt;");
      expect(notification?.text).toContain('"trust":"untrusted"');
      const requests = readFileSync(transcript, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        requests
          .filter(({ method }) => method === "events/poll")
          .slice(0, 2)
          .map(({ params }) => params.cursor),
      ).toEqual([null, "1"]);
      expect(await task_stop({ task_id: run.taskId })).toEqual({
        killed: true,
      });
      const stoppedTranscript = readFileSync(transcript, "utf8");
      await Bun.sleep(1_100);
      expect(readFileSync(transcript, "utf8")).toBe(stoppedTranscript);
      const resumed = await startWatch();
      await waitFor(() =>
        readFileSync(transcript, "utf8")
          .slice(stoppedTranscript.length)
          .includes("events/poll"),
      );
      const nextPoll = readFileSync(transcript, "utf8")
        .slice(stoppedTranscript.length)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find(({ method }) => method === "events/poll");
      expect(nextPoll?.params.cursor).toBe("2");
      expect(await task_stop({ task_id: resumed.taskId })).toEqual({
        killed: true,
      });
    },
    isWindows ? 30_000 : 14_000,
  );

  test(
    "drops oversized WebSocket frames before closing",
    async () => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("WebSocket test server did not expose a TCP port");
      }
      server.on("connection", (socket) => {
        socket.send(Buffer.alloc(MONITOR_EVENT_BUFFER_CHARS + 1));
      });

      try {
        const result = await monitor({
          description: "large socket frame",
          ws: { url: `ws://127.0.0.1:${address.port}` },
        });
        await waitFor(
          () => backgroundProcesses.get(result.taskId)?.status === "failed",
        );

        const eventText = queuedMessages
          .map((message) => message.text)
          .join("\n");
        expect(eventText).toContain(
          `[Dropped ${MONITOR_EVENT_BUFFER_CHARS + 1}-byte frame (exceeds ${MONITOR_EVENT_BUFFER_CHARS}); closing]`,
        );
      } finally {
        for (const client of server.clients) {
          client.terminate();
        }
        server.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test("rejects Monitor when no notification queue is connected and allows it once connected", async () => {
    setMessageQueueAdder(null);
    const prepared = await prepareToolExecutionContextForSpecificTools([
      "Monitor",
    ]);
    try {
      await expect(
        monitor({
          description: "one-shot watch",
          persistent: true,
          command: nodeCommand("setInterval(() => {}, 1000)"),
        }),
      ).rejects.toThrow("one-shot headless");
      const toolResult = await executeTool(
        "Monitor",
        {
          description: "one-shot watch",
          persistent: true,
          command: nodeCommand("setInterval(() => {}, 1000)"),
        },
        { toolContextId: prepared.contextId },
      );
      expect(toolResult.status).toBe("error");
      expect(String(toolResult.toolReturn)).toContain("one-shot headless");
      expect(backgroundProcesses.size).toBe(0);

      setMessageQueueAdder((message) => queuedMessages.push(message));
      const armed = await monitor({
        description: "connected watch",
        persistent: true,
        command: nodeCommand("setInterval(() => {}, 1000)"),
      });
      expect(armed.taskId).toMatch(/^monitor_/);
      expect(await task_stop({ task_id: armed.taskId })).toEqual({
        killed: true,
      });
    } finally {
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test("force-stops running monitors when the process exits", () => {
    const signals: Array<string | number | undefined> = [];
    backgroundProcesses.set("monitor_exit", {
      process: {
        kill(signal) {
          signals.push(signal);
        },
      },
      command: "watch",
      stdout: [],
      stderr: [],
      status: "running",
      exitCode: null,
      kind: "monitor",
    });

    stopMonitorsForProcessExit();

    expect(signals).toEqual(["SIGKILL"]);
    expect(backgroundProcesses.get("monitor_exit")).toMatchObject({
      status: "failed",
      completionNotificationSuppressed: true,
    });
  });
});
