import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __clearExecSessionsForTests,
  exec_command,
  write_stdin,
} from "@/tools/impl/exec-command";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";

const isWindows = process.platform === "win32";
const TEST_TIMEOUT_MS = isWindows ? 25_000 : 5_000;

describe("Exec command completion notifications", () => {
  let queued: QueuedMessage[] = [];
  let fixtureDir: string;

  function command(source: string): string {
    const script = join(fixtureDir, "command.cjs");
    fs.writeFileSync(script, source);
    return `"${process.execPath}" "${script}"${isWindows ? "; exit $LASTEXITCODE" : ""}`;
  }

  function notificationsFor(sessionId: string): QueuedMessage[] {
    return queued.filter((message) =>
      message.text.includes(`<task-id>exec_${sessionId}</task-id>`),
    );
  }

  async function waitForNotification(
    sessionId: string,
    timeoutMs = isWindows ? 15_000 : 5_000,
  ): Promise<QueuedMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [notification] = notificationsFor(sessionId);
      if (notification) return notification;
      await Bun.sleep(20);
    }
    throw new Error(`No exec notification queued for ${sessionId}`);
  }

  function sessionIdFrom(output: string): string {
    const sessionId = output.match(
      /Process running with session ID (\d+)/,
    )?.[1];
    expect(sessionId).toBeDefined();
    return sessionId as string;
  }

  beforeEach(() => {
    fixtureDir = fs.mkdtempSync(join(tmpdir(), "exec-notification-"));
    queued = [];
    clearPendingMessages();
    setMessageQueueAdder((message) => queued.push(message));
  });

  afterEach(() => {
    setMessageQueueAdder(null);
    clearPendingMessages();
    for (const processState of backgroundProcesses.values()) {
      try {
        processState.process.kill("SIGTERM");
      } catch {}
      if (processState.outputFile && fs.existsSync(processState.outputFile)) {
        fs.rmSync(processState.outputFile, { recursive: true, force: true });
      }
    }
    backgroundProcesses.clear();
    __clearExecSessionsForTests();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  test("write_stdin completion replaces the notification", async () => {
    const first = await exec_command({
      cmd: command("setTimeout(() => process.stdout.write('done'), 400)"),
      description: "Wait for check",
      yield_time_ms: 250,
    });
    const sessionId = sessionIdFrom(first.output);

    const result = await write_stdin({
      session_id: sessionId,
      chars: "",
      yield_time_ms: isWindows ? 10_000 : 1_000,
    });
    expect(result.output).toContain("Process exited with code 0");
    expect(result.output).toContain("done");

    await Bun.sleep(100);
    expect(notificationsFor(sessionId)).toHaveLength(0);
  });

  test(
    "scrubs secrets and bounds notification output",
    async () => {
      const secret = "notification-secret";
      const first = await exec_command({
        cmd: command(
          "setTimeout(() => process.stdout.write((process.env.PASSWORD ?? '') + 'x'.repeat(50000)), 400)",
        ),
        description: "Print bounded output",
        yield_time_ms: 250,
        secretEnv: { PASSWORD: secret },
      });
      const sessionId = sessionIdFrom(first.output);
      const notification = await waitForNotification(sessionId);

      expect(notification.text).not.toContain(secret);
      expect(notification.text).toContain("PASSWORD=&lt;REDACTED&gt;");
      expect(notification.text.length).toBeLessThan(35_000);
    },
    TEST_TIMEOUT_MS,
  );
});
