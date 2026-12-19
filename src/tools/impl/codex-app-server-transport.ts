import { spawnManagedWorkloadProcess } from "@/agent/subagents/subagent-process";
import type { CodexAppServerTransport } from "./codex-app-server-client";

export async function spawnCodexTransport(
  options: {
    configArgs?: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  },
  onStartError?: (error: NodeJS.ErrnoException) => void,
): Promise<CodexAppServerTransport> {
  const controller = new AbortController();
  const { process: child, completion } = await spawnManagedWorkloadProcess(
    "codex",
    [...(options.configArgs ?? []), "app-server", "--stdio"],
    {
      ...options,
      signal: controller.signal,
    },
  );
  if (onStartError) {
    child.stdin.on("error", () => {});
    child.once("error", onStartError);
  }
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => controller.abort(),
    childExit: new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }),
    exited: completion.then(({ exitCode, exitSignal }) => ({
      code: exitCode,
      signal: exitSignal,
    })),
  };
}

export type CodexTransportFactory = (
  ...args: Parameters<typeof spawnCodexTransport>
) => CodexAppServerTransport | Promise<CodexAppServerTransport>;
