import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import MonitorSchema from "@/tools/schemas/Monitor.json";
import { TOOLSET_CATALOG } from "@/tools/toolset-catalog";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  MONITOR_OUTPUT_FILE_BYTES,
  monitor,
  stopMonitorsForProcessExit,
} from "./monitor";
import {
  MONITOR_EVENT_BUFFER_CHARS,
  MONITOR_EVENT_LINE_CHARS,
} from "./monitor-event-stream";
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

  test("is exposed in the Anthropic and Codex toolsets", () => {
    expect(TOOLSET_CATALOG.default.tools).toContain("Monitor");
    expect(TOOLSET_CATALOG.codex.tools).toContain("Monitor");
  });

  test("matches the reference schema defaults and descriptions", () => {
    expect(MonitorSchema.required).toEqual([]);
    expect(MonitorSchema).not.toHaveProperty("oneOf");
    expect(MonitorSchema.properties.description.description).toBe(
      "Clear, concise user-facing description of the update you are waiting for. This may be shown directly in chat, so make it grammatical by itself. Describe the expected event, not the polling command or monitor implementation. Prefer `CI results and review comments for the auth fix`, `Deployment completion or failure`, or `New errors in the API logs` over internal labels like `PR checks and state transitions`. Required unless `resume` is set.",
    );
    expect(MonitorSchema.properties.timeout_ms).toMatchObject({
      minimum: 1000,
      default: 300000,
      description:
        "Kill the monitor after this deadline. Default 300000ms. Maximum {{MONITOR_MAX_TIMEOUT}}. Ignored when persistent is true.",
    });
    expect(MonitorSchema.properties.persistent).toMatchObject({
      default: false,
      description:
        "Run until TaskStop or session end. In managed Cloud sandboxes, it still stops after {{MONITOR_MAX_TIMEOUT}} (this sandbox's monitor cap); elsewhere there is no timeout. Call Monitor again to re-arm it. For much longer waits in Cloud, use Wake/cron.",
    });
    expect(MonitorSchema.properties.ws.properties.protocols).not.toHaveProperty(
      "uniqueItems",
    );
  });

  test.each(["command", "websocket"] as const)(
    "caps persistent %s monitors in Cloud and notifies once",
    async (source) => {
      process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
      const realSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(
        Object.assign(
          (...[callback, ms, ...args]: Parameters<typeof setTimeout>) =>
            realSetTimeout(callback, ms === 3_600_000 ? 50 : ms, ...args),
          { __promisify__: realSetTimeout.__promisify__ },
        ),
      );
      const server =
        source === "websocket" ? new WebSocketServer({ port: 0 }) : undefined;
      try {
        const address = server?.address();
        const result = await monitor({
          description: "Cloud lifetime test",
          persistent: true,
          timeout_ms: 1000,
          parentScope: { agentId: "agent-cloud", conversationId: "conv-cloud" },
          ...(source === "command"
            ? { command: nodeCommand("setInterval(() => {}, 1000)") }
            : {
                ws: {
                  url: `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`,
                },
              }),
        });
        expect(result).toMatchObject({
          timeoutMs: 3_600_000,
          persistent: false,
        });
        expect(timers.mock.calls.some(([, ms]) => ms === 3_600_000)).toBe(true);
        await waitFor(
          () => backgroundProcesses.get(result.taskId)?.status === "failed",
        );
        const notifications = queuedMessages.filter((message) =>
          message.text.includes("1-hour"),
        );
        expect(notifications).toHaveLength(1);
        expect(notifications[0]).toMatchObject({
          agentId: "agent-cloud",
          conversationId: "conv-cloud",
        });
        expect(notifications[0]?.text).not.toContain("Wake or cron");
        if (server) await waitFor(() => server.clients.size === 0);
      } finally {
        timers.mockRestore();
        server?.close();
      }
    },
    isWindows ? 35_000 : 5_000,
  );

  test(
    "preserves shorter Cloud monitor deadlines",
    async () => {
      process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
      const result = await monitor({
        description: "short Cloud watch",
        command: nodeCommand("setInterval(() => {}, 1000)"),
        timeout_ms: 1000,
      });
      expect(result).toMatchObject({ timeoutMs: 1000, persistent: false });
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );
      expect(
        queuedMessages.some((message) => message.text.includes("1-hour")),
      ).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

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

  test("does not start either source after its tool execution was interrupted", async () => {
    const controller = new AbortController();
    controller.abort();
    const size = backgroundProcesses.size;
    for (const source of [
      { command: nodeCommand("setInterval(() => {}, 1000)") },
      { ws: { url: "ws://127.0.0.1:1" } },
    ]) {
      await expect(
        monitor({
          ...source,
          description: "Interrupted before startup",
          persistent: true,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(backgroundProcesses.size).toBe(size);
    expect(queuedMessages).toEqual([]);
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
    "manager-created monitors keep the captured turn identity",
    async () => {
      const scope = {
        agentId: "agent-captured",
        conversationId: "conv-captured",
        actingUserId: "user-captured",
      };
      const prepared = await prepareToolExecutionContextForSpecificTools(
        ["Monitor"],
        { runtimeContext: scope },
      );
      try {
        const result = await runWithRuntimeContext(
          {
            agentId: "agent-other",
            conversationId: "conv-other",
            actingUserId: "user-other",
          },
          () =>
            executeTool(
              "Monitor",
              {
                description: "Captured owner",
                command: nodeCommand('console.log("captured event")'),
                timeout_ms: 5000,
              },
              { toolContextId: prepared.contextId },
            ),
        );
        expect(result.status).toBe("success");
        await waitFor(() => queuedMessages.length > 0);
        expect(
          queuedMessages.every(
            (message) =>
              message.agentId === scope.agentId &&
              message.conversationId === scope.conversationId &&
              message.actingUserId === scope.actingUserId,
          ),
        ).toBe(true);
      } finally {
        releaseToolExecutionContext(prepared.contextId);
      }
    },
    TEST_TIMEOUT_MS,
  );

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
    "accepts an empty ws placeholder and uses the reference defaults",
    async () => {
      const result = await monitor({
        description: "defaults",
        command: nodeCommand('process.stdout.write("done\\n")'),
        ws: { url: "", protocols: [] },
      });

      expect(result).toMatchObject({ timeoutMs: 300000, persistent: false });
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "points PR polling commands at WatchPR without refusing them",
    async () => {
      const result = await monitor({
        description: "pr poll",
        timeout_ms: 5000,
        persistent: false,
        command: "echo gh pr view 42 -R octo-org/octo-repo --json state",
      });

      const text = result.content[0]?.text ?? "";
      expect(text).toContain(`Monitor started (task ${result.taskId}`);
      expect(text.trimEnd().split("\n").at(-1)).toBe(
        "This command polls a GitHub pull request. WatchPR also reports reviews, comments, conflicts and pushes; stop this monitor with TaskStop and call WatchPR on https://github.com/octo-org/octo-repo/pull/42 instead.",
      );
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "streams command stdout as scoped notifications and records stderr",
    async () => {
      const prefix = "🧡".padEnd(MONITOR_EVENT_LINE_CHARS - 1, "a");
      const stdout = `first\nsecond\n${prefix}🧡tail\n`;
      const result = await monitor({
        description: "build output",
        timeout_ms: 5000,
        persistent: false,
        command: nodeCommand(
          `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write("warning\\n")`,
        ),
        parentScope: {
          agentId: "agent-monitor",
          conversationId: "conv-monitor",
        },
      });

      expect(result.timeoutMs).toBe(5000);
      expect(result.persistent).toBe(false);
      expect(result.content[0]?.text).toContain(
        `Monitor started (task ${result.taskId}, timeout 5000ms)`,
      );
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );

      const event = queuedMessages.find((message) =>
        message.text.includes("<event>"),
      );
      expect(event).toMatchObject({
        kind: "task_notification",
        agentId: "agent-monitor",
        conversationId: "conv-monitor",
      });
      expect(event?.text).toContain("<summary>Monitor: build output</summary>");
      expect(event?.text).toContain("first\nsecond");
      expect(event?.text.isWellFormed()).toBe(true);
      expect(event?.text).toContain(`${prefix}...(truncated)`);
      expect(event?.text.match(/first\nsecond/g)).toHaveLength(1);
      expect(event?.text).not.toContain("warning");

      const outputFile = outputFileOf(result);
      expect(outputFile).toBe(
        backgroundProcesses.get(result.taskId)?.outputFile as string,
      );
      const output = readFileSync(outputFile, "utf8");
      expect(output).toContain("first");
      expect(output).toContain("warning");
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
    "reports whether a finished command monitor printed anything to stdout",
    async () => {
      const quiet = await monitor({
        description: "quiet source",
        timeout_ms: 5000,
        persistent: false,
        command: nodeCommand(
          'process.stderr.write("only stderr\\n"); process.stdout.write("\\n")',
        ),
      });
      const chatty = await monitor({
        description: "chatty source",
        timeout_ms: 5000,
        persistent: false,
        command: nodeCommand('process.stdout.write("line\\n")'),
      });
      await waitFor(() =>
        [quiet, chatty].every(
          (result) =>
            backgroundProcesses.get(result.taskId)?.status === "completed",
        ),
      );

      const summaryOf = (taskId: string) =>
        queuedMessages
          .find((message) =>
            message.text.includes(`<task-id>${taskId}</task-id>\n<status>`),
          )
          ?.text.match(/<summary>(.*)<\/summary>/)?.[1];
      expect(summaryOf(quiet.taskId)).toBe(
        'Monitor "quiet source" ended without producing output (exit 0)',
      );
      expect(summaryOf(chatty.taskId)).toBe(
        'Monitor "chatty source" stream ended',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "fails a command monitor when its output file cannot be written",
    async () => {
      const result = await monitor({
        description: "output write failure",
        timeout_ms: 5_000,
        persistent: false,
        command: nodeCommand(
          'process.stdout.write("start\\n"); setTimeout(() => process.stdout.write("after\\n"), 1000); setTimeout(() => {}, 30000)',
        ),
      });
      const processState = backgroundProcesses.get(result.taskId);
      expect(processState?.outputFile).toBeDefined();
      rmSync(processState?.outputFile ?? "", { force: true });
      mkdirSync(processState?.outputFile ?? "");

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "caps captured output files",
    async () => {
      const result = await monitor({
        description: "large output",
        timeout_ms: 5000,
        persistent: false,
        command: nodeCommand(
          `process.stdout.write("x".repeat(${MONITOR_OUTPUT_FILE_BYTES}), () => setTimeout(() => process.stdout.write("y"), 250))`,
        ),
      });

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );
      const outputFile = backgroundProcesses.get(result.taskId)?.outputFile;
      expect(outputFile).toBeString();
      expect(statSync(outputFile as string).size).toBe(
        MONITOR_OUTPUT_FILE_BYTES,
      );
      expect(readFileSync(outputFile as string, "utf8")).toContain(
        `[output truncated at ${MONITOR_OUTPUT_FILE_BYTES} bytes]`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "reports command monitor timeouts",
    async () => {
      const result = await monitor({
        description: "slow process",
        timeout_ms: 1000,
        persistent: false,
        command: nodeCommand("setInterval(() => {}, 1000)"),
      });

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );
      expect(
        queuedMessages.some((message) =>
          message.text.includes("Monitor timed out — re-arm if needed."),
        ),
      ).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "accepts an empty command placeholder and streams WebSocket frames",
    async () => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("WebSocket test server did not expose a TCP port");
      }
      server.on("connection", (socket) => {
        socket.send("first\nsecond");
        socket.send(Buffer.from([1, 2, 3]), { binary: true });
        socket.close(1000, "\u001b[31mdone\u001b[0m");
      });

      try {
        const result = await runWithRuntimeContext(
          { actingUserId: "user-socket" },
          () =>
            monitor({
              description: "socket events",
              timeout_ms: 5000,
              persistent: false,
              command: "",
              ws: {
                url: `ws://127.0.0.1:${address.port}/events?token=secret`,
              },
            }),
        );
        await waitFor(
          () => backgroundProcesses.get(result.taskId)?.status === "completed",
        );

        const eventText = queuedMessages
          .map((message) => message.text)
          .join("\n");
        expect(eventText).toContain("first\nsecond");
        expect(eventText).toContain("[binary frame, 3 bytes]");
        expect(eventText).toContain("[WebSocket closed: 1000 done]");
        expect(
          queuedMessages.every(
            (message) => message.actingUserId === "user-socket",
          ),
        ).toBe(true);
        expect(backgroundProcesses.get(result.taskId)?.command).toBe(
          `ws://127.0.0.1:${address.port}/events`,
        );

        const output = readFileSync(outputFileOf(result), "utf8");
        expect(output).toContain("first");
        expect(output).toContain("binary frame, 3 bytes");
        expect(output).toContain("[WebSocket closed: 1000 done]");
        expect(output).not.toContain("\u001b[31m");
      } finally {
        for (const client of server.clients) {
          client.terminate();
        }
        server.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "fails a WebSocket monitor when its output file cannot be written",
    async () => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("WebSocket test server did not expose a TCP port");
      }
      let sendFrame = (): void => {};
      const connected = new Promise<void>((resolve) => {
        server.once("connection", (socket) => {
          sendFrame = () => socket.send("frame");
          resolve();
        });
      });

      try {
        const result = await monitor({
          description: "socket output write failure",
          ws: { url: `ws://127.0.0.1:${address.port}` },
        });
        await connected;
        const processState = backgroundProcesses.get(result.taskId);
        expect(processState?.outputFile).toBeDefined();
        rmSync(processState?.outputFile ?? "", { force: true });
        mkdirSync(processState?.outputFile ?? "");

        sendFrame();

        await waitFor(
          () => backgroundProcesses.get(result.taskId)?.status === "failed",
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

  test(
    "persistent WebSocket monitors can be stopped with TaskStop",
    async () => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("WebSocket test server did not expose a TCP port");
      }
      server.on("connection", (socket) => socket.send("pending"));

      try {
        const result = await monitor({
          description: "persistent socket",
          timeout_ms: 1000,
          persistent: true,
          ws: { url: `ws://127.0.0.1:${address.port}` },
        });
        await waitFor(() =>
          readFileSync(outputFileOf(result), "utf8").includes("pending"),
        );
        expect(await task_stop({ task_id: result.taskId })).toEqual({
          killed: true,
        });
        await Bun.sleep(250);
        expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
        expect(
          queuedMessages.some((message) => message.text.includes("<event>")),
        ).toBe(false);
      } finally {
        for (const client of server.clients) {
          client.terminate();
        }
        server.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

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
