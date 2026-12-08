import { access } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { createBoundedChildRunner } from "@/utils/bounded-child";
import { singleFlight, waitWithSignal } from "@/utils/single-flight";
import { SANDBOX_EXEC_PATH } from "./seatbelt";
import type { SandboxBackend, SandboxEnforcement } from "./spec";

const FS_SANDBOX_ENV_VAR = "LETTA_FS_SANDBOX";
export const SHELL_PID_ISOLATION_ENV = "LETTA_SHELL_PID_ISOLATION";

export interface SandboxAvailability {
  backend: SandboxBackend | null;
  bwrapPath?: string;
  reason: string;
}

export interface DetectOptions {
  platform?: NodeJS.Platform;
  force?: boolean;
}

const runCapabilityCheck = createBoundedChildRunner(1);
const warnedUnavailableContexts = new Set<string>();
const UNAVAILABLE_RETRY_MS = 30_000;
let cache = new Map<string, { result: SandboxAvailability; expires: number }>();
let pending = new Map<string, Promise<SandboxAvailability>>();

function environmentKey(platform: NodeJS.Platform): string {
  return JSON.stringify([platform, process.env.PATH, process.cwd()]);
}

function cachedResult(key: string): SandboxAvailability | undefined {
  const entry = cache.get(key);
  return entry && entry.expires > Date.now() ? entry.result : undefined;
}

function remember(key: string, result: SandboxAvailability, entries = cache) {
  if (!entries.has(key) && entries.size >= 64) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(key, {
    result,
    expires: result.backend ? Infinity : Date.now() + UNAVAILABLE_RETRY_MS,
  });
  return result;
}

export function getCachedSandboxBackendSync(
  probe: () => SandboxAvailability,
): SandboxAvailability {
  const key = environmentKey(process.platform);
  return cachedResult(key) ?? remember(key, probe());
}

export function detectSandboxBackend(
  options: DetectOptions = {},
): Promise<SandboxAvailability> {
  const platform = options.platform ?? process.platform;
  const key = environmentKey(platform);
  if (!options.force && !pending.has(key)) {
    const cached = cachedResult(key);
    if (cached) return Promise.resolve(cached);
  }
  const entries = cache;
  return singleFlight(pending, key, async () => {
    const result = await probe(platform);
    return remember(key, result, entries);
  });
}

export function resetSandboxAvailabilityCache(): void {
  cache = new Map();
  pending = new Map();
}

export function resetSandboxUnavailableWarnings(): void {
  warnedUnavailableContexts.clear();
}

export function isFsSandboxEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[FS_SANDBOX_ENV_VAR]?.trim().toLowerCase();
  return value !== "0" && value !== "false";
}

export function isShellPidIsolationEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[SHELL_PID_ISOLATION_ENV]?.trim().toLowerCase();
  return value !== "0" && value !== "false";
}

export function resolveDefaultSandboxEnforcement(
  env: NodeJS.ProcessEnv = process.env,
): SandboxEnforcement {
  return env[FS_SANDBOX_ENV_VAR]?.trim().toLowerCase() === "strict"
    ? "fail-closed"
    : "best-effort";
}

export function warnSandboxBackendUnavailable(
  availability: SandboxAvailability,
  context: string,
): void {
  if (availability.backend) return;
  const key = `${context}:${availability.reason}`;
  if (warnedUnavailableContexts.has(key)) return;
  warnedUnavailableContexts.add(key);
  console.warn(
    `[sandbox] WARNING: ${context} requested filesystem isolation, but no ` +
      `kernel sandbox backend is available (${availability.reason}). ` +
      `Continuing without filesystem sandbox isolation.`,
  );
}

export function* sandboxChecks(
  platform: NodeJS.Platform,
): Generator<{ file: string; args?: string[] }, SandboxAvailability, boolean> {
  if (platform === "darwin") {
    if (!(yield { file: SANDBOX_EXEC_PATH })) {
      return { backend: null, reason: `${SANDBOX_EXEC_PATH} not found` };
    }
    if (
      yield {
        file: SANDBOX_EXEC_PATH,
        args: ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      }
    ) {
      return { backend: "seatbelt", reason: "sandbox-exec available" };
    }
    return { backend: null, reason: "sandbox-exec probe failed" };
  }
  if (platform === "linux") {
    for (const dir of (process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)) {
      const file = join(dir, "bwrap");
      if (!(yield { file })) continue;
      if (!(yield { file, args: ["--version"] })) break;
      if (
        !(yield {
          file,
          args: [
            "--unshare-user",
            "--unshare-pid",
            "--ro-bind",
            "/",
            "/",
            "--proc",
            "/proc",
            "/bin/true",
          ],
        })
      ) {
        return {
          backend: null,
          reason: "bwrap present but user namespaces are unavailable",
        };
      }
      return { backend: "bwrap", bwrapPath: file, reason: "bwrap available" };
    }
    return { backend: null, reason: "bwrap not found on PATH" };
  }
  return {
    backend: null,
    reason: `no filesystem sandbox backend for platform "${platform}"`,
  };
}

async function probe(platform: NodeJS.Platform): Promise<SandboxAvailability> {
  const signal = AbortSignal.timeout(10_000);
  const cwd = process.cwd();
  const env = { ...process.env };
  const checks = sandboxChecks(platform);
  let step = checks.next();
  while (!step.done) {
    const { file, args } = step.value;
    const check = args
      ? runCapabilityCheck(file, args, { timeoutMs: 5000, signal, cwd, env })
      : waitWithSignal(access(resolve(cwd, file)), signal);
    step = checks.next(
      await check.then(
        () => true,
        () => false,
      ),
    );
  }
  return step.value;
}
