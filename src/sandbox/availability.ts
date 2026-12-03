import { access } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { createBoundedChildRunner } from "@/utils/bounded-child";
import { singleFlight, waitWithSignal } from "@/utils/single-flight";
import type { SandboxBackend } from "./policy.js";
import { SANDBOX_EXEC_PATH } from "./seatbelt.js";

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
let cached: { key: string; result: Promise<SandboxAvailability> } | undefined;
let pending = new Map<string, Promise<SandboxAvailability>>();

export function detectSandboxBackend(
  options: DetectOptions = {},
): Promise<SandboxAvailability> {
  const platform = options.platform ?? process.platform;
  const key = JSON.stringify([platform, process.env.PATH, process.cwd()]);
  if (!options.platform && !options.force && cached?.key === key)
    return cached.result;
  const result = singleFlight(pending, key, () => probe(platform));
  if (!options.platform) cached = { key, result };
  return result;
}

export function resetSandboxAvailabilityCache(): void {
  cached = undefined;
  pending = new Map();
}

export function isFsSandboxEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.LETTA_FS_SANDBOX?.trim().toLowerCase();
  return value !== "0" && value !== "false";
}

export function isShellSandboxEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.LETTA_FS_SANDBOX?.trim().toLowerCase();
  return value === "1" || value === "true";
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
          args: ["--ro-bind", "/", "/", "--unshare-user", "/bin/true"],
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
