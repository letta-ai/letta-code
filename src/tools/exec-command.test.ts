import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { checkPermission } from "@/permissions/checker";
import {
  __clearExecSessionsForTests,
  exec_command,
  write_stdin,
} from "@/tools/impl/exec-command";
import {
  __resetBackgroundRetentionConfigForTests,
  backgroundProcesses,
} from "@/tools/impl/process_manager";
import { resolveExecShell } from "@/tools/impl/shell-launchers";
import { clearPendingMessages } from "@/utils/message-queue-bridge";

const isWindows = process.platform === "win32";

function deleteOverflowFiles(output: string): void {
  for (const match of output.matchAll(
    /\[Full output written to: (.+?\.txt)\]/g,
  )) {
    const filePath = match[1];
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}

function interruptDecision(sessionId: number) {
  return checkPermission(
    "write_stdin",
    { session_id: sessionId, chars: "\u0003" },
    {},
    process.cwd(),
    { mode: "standard" },
  ).decision;
}

test.skipIf(!isWindows)(
  "exec_command resolves Windows shell paths by name",
  async () => {
    const powershell =
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    expect(await resolveExecShell("C:\\fake\\CMD.EXE")).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(await resolveExecShell("C:\\fake\\powershell.exe")).toBe(
      fs.existsSync(powershell) ? powershell : pwsh,
    );
    expect(await resolveExecShell("pwsh")).toBe(
      fs.existsSync(pwsh) ? pwsh : powershell,
    );
  },
);

describe.skipIf(isWindows)("Codex unified exec tools", () => {
  test("exec_command resolves shell hints to system shells", async () => {
    for (const shell of [
      "python3",
      "/tmp/fake/bash",
      "C:\\fake\\BASH.EXE",
      "sh",
    ]) {
      const result = await exec_command({
        shell,
        cmd: shell.toLowerCase().includes("bash")
          ? 'test -n "$BASH_VERSION" && printf resolved'
          : "printf resolved",
        login: false,
        yield_time_ms: 5000,
      });
      expect(result.output).toContain("Output:\nresolved");
    }
  });

  beforeEach(() => {
    __resetBackgroundRetentionConfigForTests();
    clearPendingMessages();
  });

  afterEach(() => {
    const outputFiles = Array.from(backgroundProcesses.values())
      .map((proc) => proc.outputFile)
      .filter((filePath): filePath is string => Boolean(filePath));

    for (const proc of backgroundProcesses.values()) {
      try {
        proc.process.kill("SIGTERM");
      } catch {}
    }
    backgroundProcesses.clear();
    __clearExecSessionsForTests();
    __resetBackgroundRetentionConfigForTests();
    clearPendingMessages();

    for (const outputFile of outputFiles) {
      if (fs.existsSync(outputFile)) {
        fs.rmSync(outputFile, { recursive: true, force: true });
      }
    }
  });

  test("redacts split invocation secrets from output and transcript files", async () => {
    const secret = "he$$o";
    const result = await exec_command({
      cmd: "node -e \"const value = process.env.PASSWORD ?? ''; process.stdout.write(value.slice(0, 2)); setTimeout(() => process.stdout.write(value.slice(2)), 25)\"",
      secretEnv: { PASSWORD: secret },
    });

    expect(result.output).toContain("PASSWORD=<REDACTED>");
    expect(result.output).not.toContain(secret);
    const outputFile = Array.from(backgroundProcesses.values()).at(
      -1,
    )?.outputFile;
    expect(fs.readFileSync(outputFile as string, "utf8")).not.toContain(secret);
  });

  test("scrubs invocation secrets before writing overflow output", async () => {
    const secret = "he$$o";
    const result = await exec_command({
      cmd: "node -e \"process.stdout.write((process.env.PASSWORD ?? '') + 'x'.repeat(50000))\"",
      secretEnv: { PASSWORD: secret },
      max_output_tokens: 80_000,
    });

    const overflowPath = result.output.match(
      /\[Full output written to: (.+?\.txt)\]/,
    )?.[1];
    expect(overflowPath).toBeString();
    const overflow = fs.readFileSync(overflowPath as string, "utf8");
    expect(overflow).toContain("PASSWORD=<REDACTED>");
    expect(overflow).not.toContain(secret);
    deleteOverflowFiles(result.output);
  });

  test("returns session id for running command and write_stdin polls it", async () => {
    const runtimeScope = { agentId: "agent-1", conversationId: "conv-1" };
    const first = await exec_command({
      cmd: "printf start; sleep 0.5; printf done",
      yield_time_ms: 250,
      parentScope: runtimeScope,
    });

    const match = first.output.match(/Process running with session ID (\d+)/);
    expect(match?.[1]).toBeDefined();
    expect(first.output).toContain("Output:\nstart");
    expect(backgroundProcesses.get(match?.[1] ?? "")?.runtimeScope).toEqual(
      runtimeScope,
    );

    const second = await write_stdin({
      session_id: Number(match?.[1]),
      chars: "",
      yield_time_ms: 1000,
    });

    expect(second.output).toContain("Process exited with code 0");
    expect(second.output).toContain("Output:\ndone");

    await expect(
      write_stdin({
        session_id: Number(match?.[1]),
        chars: "",
      }),
    ).rejects.toThrow("Unknown process id");
  });

  test("fails the session when its output file cannot be written", async () => {
    const first = await exec_command({
      cmd: "printf 'start\\n'; sleep 1; printf 'after\\n'; sleep 30",
      yield_time_ms: 250,
    });
    const sessionId = first.output.match(
      /Process running with session ID (\d+)/,
    )?.[1];
    expect(sessionId).toBeDefined();

    const processState = backgroundProcesses.get(sessionId ?? "");
    expect(processState?.outputFile).toBeDefined();
    fs.rmSync(processState?.outputFile ?? "", { force: true });
    fs.mkdirSync(processState?.outputFile ?? "");

    await Bun.sleep(1_250);

    expect(backgroundProcesses.get(sessionId ?? "")?.status).toBe("failed");
  });

  test("empty write_stdin polls abort promptly", async () => {
    const first = await exec_command({
      cmd: "sleep 2",
      yield_time_ms: 250,
    });

    const match = first.output.match(/Process running with session ID (\d+)/);
    expect(match?.[1]).toBeDefined();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    const startedAt = Date.now();
    try {
      await expect(
        write_stdin({
          session_id: Number(match?.[1]),
          chars: "",
          yield_time_ms: 30_000,
          signal: controller.signal,
        }),
      ).rejects.toThrow("The operation was aborted");
    } finally {
      clearTimeout(timer);
    }

    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  test("write_stdin sends input to tty-enabled sessions", async () => {
    const first = await exec_command({
      cmd: "cat",
      tty: true,
      yield_time_ms: 50,
    });

    const match = first.output.match(/Process running with session ID (\d+)/);
    expect(match?.[1]).toBeDefined();

    expect(interruptDecision(Number(match?.[1]))).toBe("ask");

    const second = await write_stdin({
      session_id: Number(match?.[1]),
      chars: "hello\n",
      yield_time_ms: 200,
    });

    expect(second.output).toContain("Process running with session ID");
    expect(second.output).toContain("Output:\nhello");
  });

  test("aborted write_stdin does not deliver input to tty sessions", async () => {
    const first = await exec_command({
      cmd: "cat",
      tty: true,
      yield_time_ms: 50,
    });

    const sessionId = Number(
      first.output.match(/Process running with session ID (\d+)/)?.[1],
    );
    expect(sessionId).toBeGreaterThan(0);

    await expect(
      write_stdin({
        session_id: sessionId,
        chars: "stale-input\n",
        yield_time_ms: 200,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow("The operation was aborted");

    const next = await write_stdin({
      session_id: sessionId,
      chars: "fresh-input\n",
      yield_time_ms: 500,
    });

    expect(next.output).toContain("Process running with session ID");
    expect(next.output).toContain("fresh-input");
    expect(next.output).not.toContain("stale-input");
  });

  test("tty-enabled sessions allocate a terminal device", async () => {
    const result = await exec_command({
      cmd: "test -t 0 && printf tty || printf pipe",
      tty: true,
    });

    expect(result.output).toContain("Process exited with code 0");
    expect(result.output).toContain("Output:\ntty");
  });

  test("write_stdin interrupts non-tty sessions with Ctrl-C", async () => {
    const first = await exec_command({
      cmd: "trap 'printf interrupted; exit 23' INT; while :; do sleep 1; done",
      yield_time_ms: 250,
    });

    const match = first.output.match(/Process running with session ID (\d+)/);
    expect(match?.[1]).toBeDefined();

    expect(interruptDecision(Number(match?.[1]))).toBe("allow");

    const second = await write_stdin({
      session_id: Number(match?.[1]),
      chars: "\u0003",
      yield_time_ms: 5_000,
    });

    expect(second.output).toContain("Process exited with code 23");
    expect(second.output).toContain("Output:\ninterrupted");
  });

  test("aborted write_stdin does not interrupt non-tty sessions", async () => {
    const first = await exec_command({
      cmd: "trap 'printf interrupted; exit 23' INT; sleep 1; printf finished",
      yield_time_ms: 250,
    });

    const sessionId = Number(
      first.output.match(/Process running with session ID (\d+)/)?.[1],
    );
    expect(sessionId).toBeGreaterThan(0);

    await expect(
      write_stdin({
        session_id: sessionId,
        chars: "\u0003",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow("The operation was aborted");

    const next = await write_stdin({
      session_id: sessionId,
      chars: "",
      yield_time_ms: 5_000,
    });

    expect(next.output).toContain("Process exited with code 0");
    expect(next.output).toContain("Output:\nfinished");
  });
});
