import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { getCommandProcessFactory } from "@/utils/package-manager-spawn";

export async function killChildTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    const killer = spawn(
      systemRoot
        ? join(systemRoot, "System32", "taskkill.exe")
        : "taskkill.exe",
      ["/pid", String(child.pid), "/t", "/f"],
      {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
        killSignal: "SIGKILL",
      },
    );
    killer.on("error", () => child.kill("SIGKILL"));
    const code = await new Promise<number | null>((resolve) =>
      killer.once("close", resolve),
    );
    if (code !== 0) child.kill("SIGKILL");
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

interface ChildOptions {
  timeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  input?: Buffer;
  maxBuffer?: number;
  windowsShim?: boolean;
}

async function executeChild(
  command: string,
  args: string[],
  options: ChildOptions,
  signal: AbortSignal,
): Promise<Buffer> {
  const start = options.windowsShim ? getCommandProcessFactory() : spawn;
  const child = start(command, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const limit = options.maxBuffer ?? 64 * 1024;
  let size = 0;
  let error: Error | undefined;
  let termination: Promise<void> | undefined;
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  const finished = Promise.withResolvers<number | null>();
  child.once("close", finished.resolve);
  const stop = (reason: Error) => {
    error ??= reason;
    if (!child.pid || termination) return;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    finished.resolve(exited);
    termination = killChildTree(child);
  };
  const abort = () => stop(signal.reason);
  const collect = (chunks: Buffer[], chunk: Buffer) => {
    if (error) return;
    size += chunk.length;
    if (size > limit) stop(new Error(`${command} exceeded the output limit`));
    else chunks.push(chunk);
  };
  child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
  child.once("error", (cause) => {
    error ??= cause;
  });
  let inputError: Error | undefined;
  child.stdin?.on("error", (cause) => {
    inputError = cause;
  });
  child.stdin?.end(options.input);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    const code = await finished.promise;
    await termination;
    if (error) throw error;
    if (code !== 0) {
      throw Object.assign(
        new Error(
          Buffer.concat(stderr).toString().trim() ||
            `${command} exited with code ${code}`,
        ),
        { code },
      );
    }
    if (inputError) throw inputError;
    return Buffer.concat(stdout);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createBoundedChildRunner(maxChildren: number) {
  let active = 0;
  const waiters = new Set<() => void>();

  return async (
    command: string,
    args: string[],
    options: ChildOptions,
  ): Promise<Buffer> => {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([deadline, options.signal])
      : deadline;
    signal.throwIfAborted();
    if (active < maxChildren) {
      active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          waiters.delete(admit);
          reject(signal.reason);
        };
        waiters.add(admit);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }

    try {
      signal.throwIfAborted();
      return await executeChild(command, args, options, signal);
    } finally {
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else {
        active--;
      }
    }
  };
}

const run = createBoundedChildRunner(4);

export function runBoundedChild(
  command: string,
  args: string[],
  options: ChildOptions,
): Promise<Buffer> {
  return run(command, args, options);
}
