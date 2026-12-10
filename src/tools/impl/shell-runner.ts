import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { getClient } from "@/backend/api/client";
import {
  getMcpOriginatorRunId,
  hasMcpOriginatorToken,
  resolveMcpOriginatorToken,
} from "@/backend/api/mcp-originator-resolver";
import {
  createMcpSubprocessBroker,
  type McpSubprocessBroker,
} from "@/backend/api/mcp-subprocess-broker";
import { MCP_SUBPROCESS_BROKER_SOCKET_ENV } from "@/backend/api/mcp-subprocess-client";
import { isUsableDirectory } from "@/helpers/usable-directory";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import { createSecretStreamScrubber } from "@/tools/secret-substitution";
import { wrapManagedWorkloadLauncher } from "@/utils/systemd-workload-scope";
import { noteExpectedWorktreeForLauncher } from "@/websocket/listener/worktree-ownership";
import {
  createGitHubPullRequestOutputTracker,
  type ShellSourceCommand,
} from "./github-pull-request-tracker.js";

export class ShellExecutionError extends Error {
  code?: string;
  executable?: string;
  cwd?: string;
  reason?: "executable_missing" | "cwd_missing";
}

export type ShellOutputStream = "stdout" | "stderr";

export type ShellSpawnOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  sourceCommand?: ShellSourceCommand;
  signal?: AbortSignal;
  waitForProcessGroupOnClose?: boolean;
  onOutput?: (chunk: string, stream: ShellOutputStream) => void;
  tty?: boolean;
  captureOutput?: boolean;
};

export interface ShellProcessHandle {
  kill(signal?: string | number): unknown;
  interrupt(): void;
  write(input: string): void;
}

export interface ShellProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal?: string | number | null;
}

export interface RunningShellProcess {
  process: ShellProcessHandle;
  completion: Promise<ShellProcessResult>;
  terminate(): void;
}

type NodePtyExitEvent = { exitCode?: number; signal?: number };

type NodePtyProcess = {
  pid: number;
  write: (data: string) => void;
  kill: (signal?: string) => void;
  onData: (listener: (data: string) => void) => void;
  onExit: (listener: (event: NodePtyExitEvent) => void) => void;
};

type NodePtyModule = {
  spawn: (
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
    },
  ) => NodePtyProcess;
};

type ProcessEvents = {
  output(data: Buffer | string, stream: ShellOutputStream): void;
  error(error: NodeJS.ErrnoException): void;
  close(
    code: number | null,
    signal?: string | number | null,
    processGroup?: number,
  ): void;
};

const NODE_PTY_BRIDGE_SCRIPT = `
const pty = require("node-pty");
const config = JSON.parse(process.argv[1]);
const child = pty.spawn(config.executable, config.args, {
  name: "xterm-256color",
  cols: 80,
  rows: 24,
  cwd: config.cwd,
  env: process.env,
});
child.onData((data) => process.stdout.write(data));
child.onExit(({ exitCode }) => process.exit(typeof exitCode === "number" ? exitCode : 1));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => child.write(data));
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
`;

export const FORCE_KILL_GRACE_MS = 2000;

function buildSpawnError(
  err: NodeJS.ErrnoException,
  executable: string,
  cwd: string,
): ShellExecutionError {
  let message = `Failed to execute command: ${err?.message || "unknown error"}`;
  let reason: ShellExecutionError["reason"];
  if (err?.code === "ENOENT") {
    if (isUsableDirectory(cwd)) {
      message = `Executable not found: ${executable}`;
      reason = "executable_missing";
    } else {
      message = `Working directory not found: ${cwd}`;
      reason = "cwd_missing";
    }
  }

  const execError = new ShellExecutionError(message);
  execError.code = err?.code;
  execError.executable = executable;
  execError.cwd = cwd;
  execError.reason = reason;
  return execError;
}

function buildTimeoutError(
  stdout: string,
  stderr: string,
  code: number | null,
): Error {
  return Object.assign(new Error("Command timed out"), {
    killed: true,
    signal: "SIGTERM",
    stdout,
    stderr,
    code,
  });
}

function buildAbortError(stdout: string, stderr: string): Error {
  return Object.assign(new Error("The operation was aborted"), {
    name: "AbortError",
    code: "ABORT_ERR",
    stdout,
    stderr,
  });
}

function buildPtyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const ptyEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      ptyEnv[key] = value;
    }
  }
  ptyEnv.TERM = ptyEnv.TERM || "xterm-256color";
  ptyEnv.COLORTERM = ptyEnv.COLORTERM || "truecolor";
  return ptyEnv;
}

function killChildProcessTree(
  childProcess: ChildProcess,
  signal: string | number = "SIGTERM",
): void {
  if (!childProcess.pid) {
    return;
  }

  if (process.platform === "win32") {
    const taskkill = spawn(
      "taskkill.exe",
      ["/pid", String(childProcess.pid), "/t", "/f"],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    );
    taskkill.once("error", () => {
      try {
        childProcess.kill("SIGKILL");
      } catch {}
    });
    taskkill.once("close", (code) => {
      if (code === 0) return;
      try {
        childProcess.kill("SIGKILL");
      } catch {}
    });
    return;
  }

  try {
    process.kill(-childProcess.pid, signal as NodeJS.Signals);
  } catch {
    try {
      childProcess.kill(signal as NodeJS.Signals);
    } catch {}
  }
}

function interruptChildProcessTree(childProcess: ChildProcess): void {
  if (process.platform === "win32") {
    throw new ShellExecutionError(
      "Process interrupt is not supported on Windows",
    );
  }
  killChildProcessTree(childProcess, "SIGINT");
}

function createPipeProcessKiller(
  childProcess: ChildProcess,
): ShellProcessHandle["kill"] {
  let exited = false;
  let forced = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  childProcess.once("close", () => clearTimeout(drainTimer));
  const closePipes = () => {
    if (!exited || !forced || drainTimer) return;
    drainTimer = setTimeout(() => {
      childProcess.stdin?.destroy();
      childProcess.stdout?.destroy();
      childProcess.stderr?.destroy();
    }, 100);
  };
  childProcess.once("exit", () => {
    exited = true;
    closePipes();
  });
  return (signal?: string | number) => {
    forced ||=
      process.platform === "win32" || signal === "SIGKILL" || signal === 9;
    killChildProcessTree(childProcess, signal);
    closePipes();
  };
}

function spawnPipeProcess(
  launcher: string[],
  options: ShellSpawnOptions,
  events: ProcessEvents,
): ShellProcessHandle {
  const [executable, ...args] = launcher;
  if (!executable) {
    throw new ShellExecutionError("Executable is required");
  }

  const childProcess: ChildProcess = spawn(executable, args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  childProcess.stdout?.on("data", (chunk: Buffer) => {
    events.output(chunk, "stdout");
  });
  childProcess.stderr?.on("data", (chunk: Buffer) => {
    events.output(chunk, "stderr");
  });
  childProcess.on("error", events.error);
  childProcess.on("close", (code, signal) => {
    events.close(
      code,
      signal,
      process.platform === "win32" ? undefined : childProcess.pid,
    );
  });

  return {
    kill: createPipeProcessKiller(childProcess),
    interrupt() {
      interruptChildProcessTree(childProcess);
    },
    write(_input: string) {},
  };
}

function spawnPtyBridgeProcess(
  launcher: string[],
  options: ShellSpawnOptions,
  events: ProcessEvents,
): ShellProcessHandle {
  const [executable, ...args] = launcher;
  if (!executable) {
    throw new ShellExecutionError("Executable is required");
  }

  const childProcess: ChildProcess = spawn(
    "node",
    [
      "-e",
      NODE_PTY_BRIDGE_SCRIPT,
      JSON.stringify({ executable, args, cwd: options.cwd }),
    ],
    {
      cwd: options.cwd,
      env: buildPtyEnv(options.env),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );

  childProcess.stdout?.on("data", (chunk: Buffer) => {
    events.output(chunk, "stdout");
  });
  childProcess.stderr?.on("data", (chunk: Buffer) => {
    events.output(chunk, "stderr");
  });
  childProcess.on("error", events.error);
  childProcess.on("close", events.close);

  return {
    kill: createPipeProcessKiller(childProcess),
    interrupt() {
      interruptChildProcessTree(childProcess);
    },
    write(input: string) {
      childProcess.stdin?.write(input);
    },
  };
}

function spawnNativePtyProcess(
  launcher: string[],
  options: ShellSpawnOptions,
  events: ProcessEvents,
): ShellProcessHandle {
  const [executable, ...args] = launcher;
  if (!executable) {
    throw new ShellExecutionError("Executable is required");
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pty = require("node-pty") as NodePtyModule;
  const ptyProcess = pty.spawn(executable, args, {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: options.cwd,
    env: buildPtyEnv(options.env),
  });

  ptyProcess.onData((data) => events.output(data, "stdout"));
  ptyProcess.onExit(({ exitCode, signal }) => {
    events.close(typeof exitCode === "number" ? exitCode : null, signal);
  });

  return {
    kill(signal?: string | number) {
      ptyProcess.kill(typeof signal === "string" ? signal : undefined);
    },
    interrupt() {
      ptyProcess.kill("SIGINT");
    },
    write(input: string) {
      ptyProcess.write(input);
    },
  };
}

function spawnPtyProcess(
  launcher: string[],
  options: ShellSpawnOptions,
  events: ProcessEvents,
): ShellProcessHandle {
  return typeof Bun !== "undefined"
    ? spawnPtyBridgeProcess(launcher, options, events)
    : spawnNativePtyProcess(launcher, options, events);
}

export function startShellProcess(
  launcher: string[],
  options: ShellSpawnOptions,
): RunningShellProcess {
  const runtimeContext = getRuntimeContext();
  const currentRunId = () => getMcpOriginatorRunId(runtimeContext);
  const initialOrigin = currentRunId();
  const brokerAgentId = runtimeContext?.agentId;
  const conversationId = runtimeContext?.conversationId?.trim();
  let broker: McpSubprocessBroker | null = null;
  if (
    brokerAgentId &&
    (initialOrigin ||
      (runtimeContext.connectionId &&
        runtimeContext.resolveMcpOriginatorSuperRunId) ||
      (conversationId &&
        conversationId !== "default" &&
        !options.env[MCP_SUBPROCESS_BROKER_SOCKET_ENV]))
  ) {
    try {
      let inheritedAgentId: Promise<string> | undefined;
      const getInheritedAgentId = () => {
        inheritedAgentId ??= getMcpScopeAgentId(
          brokerAgentId,
          getRuntimeExecutionEnv(process.env, runtimeContext.executionSettings),
        );
        return inheritedAgentId;
      };
      const exportedAgentId =
        options.env?.LETTA_AGENT_ID || options.env?.AGENT_ID;
      broker = createMcpSubprocessBroker({
        agentId: brokerAgentId,
        getAllowedAgentIds: async () =>
          new Set([brokerAgentId, await getInheritedAgentId()]),
        getInheritedAgentId: async (agentId) => {
          const inherited = await getInheritedAgentId();
          return agentId === brokerAgentId ||
            agentId === inherited ||
            agentId === exportedAgentId
            ? inherited
            : undefined;
        },
        getScope: async () => {
          const runId = currentRunId();
          const token = await resolveMcpOriginatorToken(runId);
          return {
            agentId: brokerAgentId,
            originatorToken: runId === currentRunId() ? token : undefined,
            conversationId: runtimeContext.conversationId ?? undefined,
          };
        },
        getGoogleWorkspaceOriginatorToken:
          initialOrigin && hasMcpOriginatorToken(initialOrigin)
            ? async () => {
                if (currentRunId() !== initialOrigin) return undefined;
                const token = await resolveMcpOriginatorToken(initialOrigin);
                return currentRunId() === initialOrigin ? token : undefined;
              }
            : undefined,
        getClient: async () => await getClient(),
      });
    } catch {}
  }
  const launchOptions: ShellSpawnOptions = broker
    ? { ...options, env: { ...options.env, ...broker.env } }
    : options;
  const managedLauncher = wrapManagedWorkloadLauncher(launcher, {
    env: launchOptions.env,
  });
  const [executable] = managedLauncher;
  if (!executable) {
    broker?.close();
    throw new ShellExecutionError("Executable is required");
  }
  if (!isUsableDirectory(launchOptions.cwd)) {
    broker?.close();
    throw buildSpawnError(
      { code: "ENOENT" } as NodeJS.ErrnoException,
      executable,
      launchOptions.cwd,
    );
  }

  noteExpectedWorktreeForLauncher(launcher, launchOptions.cwd);

  const pullRequestTracker = createGitHubPullRequestOutputTracker(
    launchOptions.sourceCommand ?? launcher,
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const outputDecoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };
  const brokerScrubbers = broker
    ? {
        stdout: createSecretStreamScrubber(broker.redactions),
        stderr: createSecretStreamScrubber(broker.redactions),
      }
    : null;
  let completed = false;
  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveCompletion!: (result: ShellProcessResult) => void;
  let rejectCompletion!: (error: Error) => void;
  const completion = new Promise<ShellProcessResult>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  const cleanup = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    }
    launchOptions.signal?.removeEventListener("abort", abortHandler);
    broker?.close();
  };

  let processHandle: ShellProcessHandle;
  let forceKillIssued = false;
  let finishGroupClose: (() => void) | undefined;
  const terminateProcess = () => {
    if (completed || forceKillTimer) return;
    if (process.platform === "win32") {
      processHandle.kill("SIGKILL");
      return;
    }

    processHandle.kill("SIGTERM");
    forceKillTimer = setTimeout(() => {
      forceKillIssued = true;
      processHandle.kill("SIGKILL");
      finishGroupClose?.();
    }, FORCE_KILL_GRACE_MS);
  };

  const abortHandler = () => {
    terminateProcess();
  };

  const emitOutput = (text: string, stream: ShellOutputStream): void => {
    if (!text) return;
    if (launchOptions.captureOutput !== false) {
      if (stream === "stdout") {
        stdoutChunks.push(Buffer.from(text));
      } else {
        stderrChunks.push(Buffer.from(text));
      }
    }
    pullRequestTracker?.append(text, stream);
    launchOptions.onOutput?.(text, stream);
  };

  const emitDecodedOutput = (text: string, stream: ShellOutputStream): void => {
    emitOutput(brokerScrubbers?.[stream].push(text) ?? text, stream);
  };

  const flushOutputDecoders = (): void => {
    emitDecodedOutput(outputDecoders.stdout.end(), "stdout");
    emitDecodedOutput(outputDecoders.stderr.end(), "stderr");
    if (brokerScrubbers) {
      emitOutput(brokerScrubbers.stdout.flush(), "stdout");
      emitOutput(brokerScrubbers.stderr.flush(), "stderr");
    }
  };

  const events: ProcessEvents = {
    output(data, stream) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      emitDecodedOutput(outputDecoders[stream].write(buffer), stream);
    },
    error(error) {
      if (completed) return;
      completed = true;
      cleanup();
      flushOutputDecoders();
      void pullRequestTracker?.finish();
      rejectCompletion(buildSpawnError(error, executable, options.cwd));
    },
    close(code, signal, processGroup) {
      if (completed) return;
      if (
        launchOptions.waitForProcessGroupOnClose &&
        forceKillTimer &&
        !forceKillIssued &&
        processGroup !== undefined
      ) {
        let groupExists = true;
        try {
          process.kill(-processGroup, 0);
        } catch (error) {
          groupExists = (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
        if (groupExists) {
          finishGroupClose = () => events.close(code, signal);
          return;
        }
      }
      completed = true;
      cleanup();
      flushOutputDecoders();
      void pullRequestTracker?.finish();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        rejectCompletion(buildTimeoutError(stdout, stderr, code));
        return;
      }
      if (launchOptions.signal?.aborted) {
        rejectCompletion(buildAbortError(stdout, stderr));
        return;
      }
      resolveCompletion({
        stdout,
        stderr,
        exitCode: code,
        ...(signal ? { signal } : {}),
      });
    },
  };

  try {
    processHandle = launchOptions.tty
      ? spawnPtyProcess(managedLauncher, launchOptions, events)
      : spawnPipeProcess(managedLauncher, launchOptions, events);
  } catch (error) {
    completed = true;
    cleanup();
    const failure = error instanceof Error ? error : new Error(String(error));
    rejectCompletion(failure);
    void completion.catch(() => {});
    throw failure;
  }

  if (launchOptions.timeoutMs) {
    timeoutTimer = setTimeout(() => {
      if (completed) return;
      timedOut = true;
      terminateProcess();
    }, launchOptions.timeoutMs);
  }
  launchOptions.signal?.addEventListener("abort", abortHandler, { once: true });
  if (launchOptions.signal?.aborted) {
    abortHandler();
  }

  return { process: processHandle, completion, terminate: terminateProcess };
}

export async function spawnWithLauncher(
  launcher: string[],
  options: ShellSpawnOptions,
): Promise<ShellProcessResult> {
  return startShellProcess(launcher, options).completion;
}
