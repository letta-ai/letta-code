import { mkdirSync } from "node:fs";
import {
  type SandboxAvailability,
  warnSandboxBackendUnavailable,
} from "./availability";
import { BWRAP_BIN, buildBwrapArgs } from "./bwrap";
import { buildSeatbeltArgs, SANDBOX_EXEC_PATH } from "./seatbelt";
import type { SandboxSpec } from "./spec";

interface WrapLauncherOptions {
  context?: string;
  chdir?: string;
}

export function wrapLauncher(
  launcher: string[],
  spec: SandboxSpec,
  availability: SandboxAvailability,
  options?: WrapLauncherOptions,
): string[] | null {
  const context = options?.context ?? "filesystem sandbox";

  if (launcher.length === 0) {
    if (spec.enforcement === "fail-closed") {
      throw new Error(`${context} requires a non-empty launcher.`);
    }
    return null;
  }

  if (!availability.backend) {
    if (spec.enforcement === "fail-closed") {
      throw new Error(
        `${context} requires a kernel sandbox backend (${availability.reason}).`,
      );
    }
    warnSandboxBackendUnavailable(availability, context);
    return null;
  }

  for (const root of spec.filesystem.ensureWritableRoots ?? []) {
    try {
      mkdirSync(root, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }

  switch (availability.backend) {
    case "seatbelt":
      return [SANDBOX_EXEC_PATH, ...buildSeatbeltArgs(spec), "--", ...launcher];
    case "bwrap":
      return [
        availability.bwrapPath ?? BWRAP_BIN,
        ...buildBwrapArgs(
          spec,
          options?.chdir ? { chdir: options.chdir } : undefined,
        ),
        "--",
        ...launcher,
      ];
  }
}
