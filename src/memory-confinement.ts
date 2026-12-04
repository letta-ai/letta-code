import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  createMemoryConfinementLauncherWithAvailability,
  createSandboxLauncherWithAvailability,
  type MemoryConfinementLauncherInput,
  type MemoryConfinementLauncherResult,
  type SandboxLauncherInput,
  type SandboxLauncherResult,
} from "@/permissions/memory-confinement-launcher";
import {
  getCachedSandboxBackendSync,
  type SandboxAvailability,
  sandboxChecks,
} from "@/sandbox/availability";

export type {
  MemoryConfinementLauncherInput,
  MemoryConfinementLauncherResult,
  SandboxLauncherInput,
  SandboxLauncherProfile,
  SandboxLauncherResult,
} from "@/permissions/memory-confinement-launcher";
export type { SandboxBackend, SandboxEnforcement } from "@/sandbox/spec";

function detectSynchronously(): SandboxAvailability {
  const checks = sandboxChecks(process.platform);
  let step = checks.next();
  while (!step.done) {
    const { file, args } = step.value;
    step = checks.next(
      args
        ? spawnSync(file, args, {
            timeout: 5000,
            killSignal: "SIGKILL",
            windowsHide: true,
            stdio: "ignore",
          }).status === 0
        : existsSync(file),
    );
  }
  return step.value;
}

export function createMemoryConfinementLauncher(
  input: MemoryConfinementLauncherInput,
): MemoryConfinementLauncherResult {
  return createMemoryConfinementLauncherWithAvailability(
    input,
    getCachedSandboxBackendSync(detectSynchronously),
  );
}

export function createSandboxLauncher(
  input: SandboxLauncherInput,
): SandboxLauncherResult {
  return createSandboxLauncherWithAvailability(
    input,
    getCachedSandboxBackendSync(detectSynchronously),
  );
}
