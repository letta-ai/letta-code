import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { getClient } from "@/backend/api/client";
import {
  getMcpOriginatorRunId,
  resolveMcpOriginatorToken,
} from "@/backend/api/mcp-originator-resolver";
import { createMcpSubprocessBroker } from "@/backend/api/mcp-subprocess-broker";
import { MCP_SUBPROCESS_BROKER_SOCKET_ENV } from "@/backend/api/mcp-subprocess-client";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { isCommandPolicyProtectionActive } from "@/permissions/org-command-policy";
import { isFilePolicyProtectionActive } from "@/permissions/org-file-policy";
import { getRuntimeContext } from "@/runtime-context";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";
import { STDOUT_EXIT_GRACE_MS } from "@/utils/confirm-process-exit";
import { getCommandProcessFactory } from "@/utils/package-manager-spawn";
import { isProcessGroupAlive } from "@/utils/process-liveness";
import { wrapManagedWorkloadLauncher } from "@/utils/systemd-workload-scope";

const DEFAULT_FORCE_KILL_GRACE_MS = 2_000;
const FORCE_KILL_SETTLE_MS = 500;
const PROCESS_EXIT_POLL_MS = 20;

export interface SubagentProcessExit {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  error?: Error;
}

interface SpawnSubagentProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillGraceMs?: number;
}

export interface RunningSubagentProcess {
  process: ChildProcessWithoutNullStreams;
  completion: Promise<SubagentProcessExit>;
  wasAborted(): boolean;
}

function childExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalProcessGroup(
  childProcess: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (!childProcess.pid) return;

  try {
    process.kill(-childProcess.pid, signal);
  } catch {
    try {
      childProcess.kill(signal);
    } catch {}
  }
}

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, PROCESS_EXIT_POLL_MS));
  }
  return true;
}

export async function killWindowsProcessTree(
  childProcess: ChildProcessWithoutNullStreams,
): Promise<void> {
  if (!childProcess.pid || childExited(childProcess)) return;

  await new Promise<void>((resolve) => {
    const taskkill = spawn(
      "taskkill.exe",
      ["/pid", String(childProcess.pid), "/t", "/f"],
      { stdio: "ignore", windowsHide: true },
    );
    let settled = false;
    const finish = (succeeded: boolean) => {
      if (settled) return;
      settled = true;
      if (!succeeded && !childExited(childProcess)) {
        try {
          childProcess.kill("SIGKILL");
        } catch {}
      }
      resolve();
    };
    taskkill.once("error", () => finish(false));
    taskkill.once("close", (code) => finish(code === 0));
  });
}

async function terminateSubagentProcessTree(
  childProcess: ChildProcessWithoutNullStreams,
  forceKillGraceMs: number,
): Promise<boolean> {
  if (!childProcess.pid || childExited(childProcess)) return true;

  if (process.platform === "win32") {
    await killWindowsProcessTree(childProcess);
    return true;
  }

  const pid = childProcess.pid;
  signalProcessGroup(childProcess, "SIGTERM");
  if (await waitForProcessGroupExit(pid, forceKillGraceMs)) return true;

  if (!childExited(childProcess)) signalProcessGroup(childProcess, "SIGKILL");
  return waitForProcessGroupExit(pid, FORCE_KILL_SETTLE_MS);
}

function waitForChildExit(
  child: ChildProcessWithoutNullStreams,
): Promise<SubagentProcessExit> {
  return new Promise((resolve) => {
    let drain: ReturnType<typeof setTimeout> | undefined;
    let error: Error | undefined;
    const finish = (
      exitCode: number | null,
      exitSignal: NodeJS.Signals | null,
    ) => {
      clearTimeout(drain);
      resolve({ exitCode, exitSignal, ...(error && { error }) });
    };
    child.on("error", (cause) => {
      error ??= cause;
      if (!child.pid) finish(null, null);
    });
    child.once("exit", (code, signal) => {
      drain = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, STDOUT_EXIT_GRACE_MS);
    });
    child.once("close", finish);
  });
}

export function spawnSubagentProcess(
  command: string,
  args: string[],
  options: SpawnSubagentProcessOptions,
): RunningSubagentProcess {
  const context = getRuntimeContext();
  const brokerAgentId = context?.agentId;
  const inheritedScopeFrom =
    options.env.LETTA_AGENT_ID || options.env.AGENT_ID || brokerAgentId;
  let inheritedAgentId: Promise<string> | undefined;
  const broker =
    brokerAgentId && !options.env[MCP_SUBPROCESS_BROKER_SOCKET_ENV]
      ? createMcpSubprocessBroker({
          agentId: brokerAgentId,
          getAllowedAgentIds: async () =>
            new Set(
              [brokerAgentId, options.env.LETTA_PARENT_AGENT_ID].filter(
                (id): id is string => !!id,
              ),
            ),
          getInheritedAgentId: async (agentId) => {
            if (agentId !== inheritedScopeFrom) return undefined;
            inheritedAgentId ??= getMcpScopeAgentId(agentId, options.env);
            return inheritedAgentId;
          },
          getScope: async () => {
            const currentRunId = () => getMcpOriginatorRunId(context);
            const runId = currentRunId();
            const token = await resolveMcpOriginatorToken(runId);
            return {
              agentId: brokerAgentId,
              originatorToken: runId === currentRunId() ? token : undefined,
              conversationId: context.conversationId ?? undefined,
            };
          },
          getClient: async () => await getClient(),
        })
      : null;
  let childProcess: ChildProcessWithoutNullStreams;
  try {
    childProcess = getCommandProcessFactory()(command, args, {
      cwd: options.cwd,
      env: { ...options.env, ...broker?.env },
      detached: process.platform !== "win32",
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    broker?.close();
    throw error;
  }
  let aborted = false;
  let termination: Promise<boolean> | undefined;
  const processExit = waitForChildExit(childProcess);

  const abortHandler = () => {
    if (aborted || childExited(childProcess)) return;
    aborted = true;
    termination = terminateSubagentProcessTree(
      childProcess,
      options.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS,
    );
  };

  options.signal?.addEventListener("abort", abortHandler, { once: true });
  if (options.signal?.aborted) abortHandler();

  const completion = processExit.then(async (result) => {
    options.signal?.removeEventListener("abort", abortHandler);
    broker?.close();
    if (termination && !(await termination)) {
      return {
        exitCode: null,
        exitSignal: null,
        error:
          result.error ??
          new Error("Subagent process group exit was not confirmed"),
      };
    }
    return result;
  });

  return {
    process: childProcess,
    completion,
    wasAborted: () => aborted,
  };
}

export async function spawnManagedWorkloadProcess(
  command: string,
  args: string[],
  options: SpawnSubagentProcessOptions,
): Promise<RunningSubagentProcess> {
  const { launcher, env } =
    isCommandPolicyProtectionActive() || isFilePolicyProtectionActive()
      ? await applyShellSandbox([command, ...args], options.cwd, options.env, {
          skipProcessIsolation: true,
        })
      : { launcher: [command, ...args], env: options.env };
  const [managedCommand = command, ...managedArgs] =
    wrapManagedWorkloadLauncher(launcher, { env });
  return spawnSubagentProcess(managedCommand, managedArgs, { ...options, env });
}
