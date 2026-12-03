import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  createMemoryConfinementLauncherWithAvailability,
  type MemoryConfinementLauncherInput,
  type MemoryConfinementLauncherResult,
} from "@/permissions/memory-confinement-launcher";
import {
  type SandboxAvailability,
  sandboxChecks,
} from "@/sandbox/availability";

export type {
  MemoryConfinementLauncherInput,
  MemoryConfinementLauncherResult,
} from "@/permissions/memory-confinement-launcher";

let availability: SandboxAvailability | undefined;
function detectSynchronously(): SandboxAvailability {
  if (availability) return availability;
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
  availability = step.value;
  return availability;
}

export function createMemoryConfinementLauncher(
  input: MemoryConfinementLauncherInput,
): MemoryConfinementLauncherResult {
  return createMemoryConfinementLauncherWithAvailability(
    input,
    detectSynchronously(),
  );
}
