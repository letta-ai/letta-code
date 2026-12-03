import { type ChildProcess, spawn } from "node:child_process";
import { win32 } from "node:path";

export async function terminateWindowsProcessTree(
  child: ChildProcess,
): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const deadline = AbortSignal.timeout(5000);
  const succeeded = Promise.withResolvers<boolean>();
  const onTimeout = () => succeeded.resolve(false);
  deadline.addEventListener("abort", onTimeout, { once: true });
  try {
    const systemRoot =
      process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const helper = spawn(
      win32.join(systemRoot, "System32", "taskkill.exe"),
      ["/pid", String(child.pid), "/t", "/f"],
      {
        stdio: "ignore",
        windowsHide: true,
        signal: deadline,
        killSignal: "SIGKILL",
      },
    );
    helper.once("error", () => succeeded.resolve(false));
    helper.once("close", (code) => succeeded.resolve(code === 0));
    if (await succeeded.promise) return;
  } catch {
  } finally {
    deadline.removeEventListener("abort", onTimeout);
  }
  child.kill("SIGKILL");
}

export async function execBounded(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer?: number;
    stdin?: number;
    signal?: AbortSignal;
    onStdout?: (data: string) => boolean;
  },
): Promise<{ stdout: string; stderr: string }> {
  options.signal?.throwIfAborted();
  const deadline =
    options.timeoutMs > 0 ? AbortSignal.timeout(options.timeoutMs) : undefined;
  let termination: Promise<void> | undefined;
  let timedOut = false;
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== "win32",
    stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let stoppedReading = false;
  const bytes = { stdout: 0, stderr: 0 };
  let bufferError: Error | undefined;
  const collect = (stream: "stdout" | "stderr", data: string) => {
    if (stoppedReading || bufferError || timedOut || options.signal?.aborted)
      return;
    bytes[stream] += Buffer.byteLength(data);
    if (bytes[stream] > (options.maxBuffer ?? 10 * 1024 * 1024)) {
      bufferError = new Error(`${command} ${stream} exceeded maxBuffer`);
      terminate();
    } else if (stream === "stderr") stderr += data;
    else if (options.onStdout) {
      try {
        if (!options.onStdout(data)) {
          stoppedReading = true;
          terminate();
        }
      } catch (error) {
        bufferError = error instanceof Error ? error : new Error(String(error));
        terminate();
      }
    } else stdout += data;
  };
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  const finished = Promise.withResolvers<void>();
  child.once("error", finished.reject);
  child.once("close", () => finished.resolve());
  child.stdout
    ?.setEncoding("utf8")
    .on("data", (data) => collect("stdout", data));
  child.stderr
    ?.setEncoding("utf8")
    .on("data", (data) => collect("stderr", data));
  function terminate(): void {
    if (!child.pid || termination) return;
    child.stdout?.destroy();
    child.stderr?.destroy();
    finished.resolve(exited);
    if (process.platform === "win32") {
      termination = terminateWindowsProcessTree(child);
    } else {
      termination = Promise.resolve();
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  const expire = () => {
    timedOut = true;
    terminate();
  };
  deadline?.addEventListener("abort", expire, { once: true });
  options.signal?.addEventListener("abort", terminate, { once: true });
  if (deadline?.aborted) expire();
  if (options.signal?.aborted) terminate();
  try {
    await finished.promise;
  } finally {
    deadline?.removeEventListener("abort", expire);
    options.signal?.removeEventListener("abort", terminate);
    await termination;
  }
  if (options.signal?.aborted) throw options.signal.reason;
  const code = child.exitCode;
  if (timedOut || bufferError || (!stoppedReading && code !== 0)) {
    throw Object.assign(
      bufferError ??
        new Error(
          `${command} ${args.join(" ")} failed${timedOut ? " (ETIMEDOUT)" : ""}: ${stderr}`,
        ),
      {
        code: timedOut ? "ETIMEDOUT" : code,
        signal: child.signalCode,
        stdout,
        stderr,
      },
    );
  }
  return { stdout, stderr };
}
