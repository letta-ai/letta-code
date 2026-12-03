import { spawn } from "node:child_process";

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
  child.stdout
    ?.setEncoding("utf8")
    .on("data", (data) => collect("stdout", data));
  child.stderr
    ?.setEncoding("utf8")
    .on("data", (data) => collect("stderr", data));
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  const result = new Promise<{ stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (options.signal?.aborted) reject(options.signal.reason);
        else if (timedOut || bufferError || (!stoppedReading && code !== 0)) {
          reject(
            Object.assign(
              bufferError ??
                new Error(
                  `${command} ${args.join(" ")} failed${timedOut ? " (ETIMEDOUT)" : ""}: ${stderr}`,
                ),
              { code: timedOut ? "ETIMEDOUT" : code, signal, stdout, stderr },
            ),
          );
        } else resolve({ stdout, stderr });
      });
    },
  );
  function terminate(): void {
    if (!child.pid || termination) return;
    if (process.platform === "win32") {
      termination = new Promise<void>((resolve) => {
        const killer = spawn(
          "taskkill.exe",
          ["/pid", String(child.pid), "/t", "/f"],
          { stdio: "ignore", windowsHide: true },
        );
        killer.once("error", () => {
          child.kill("SIGKILL");
          resolve();
        });
        killer.once("close", (code) => {
          if (code !== 0) child.kill("SIGKILL");
          resolve();
        });
      });
    } else {
      termination = Promise.resolve();
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  options.signal?.addEventListener("abort", terminate, { once: true });
  const timer =
    options.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          terminate();
        }, options.timeoutMs)
      : undefined;
  try {
    return await result;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", terminate);
    await termination;
    await closed;
  }
}
