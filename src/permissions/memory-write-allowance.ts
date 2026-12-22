import { resolve } from "node:path";
import { getCurrentAgentId } from "@/agent/context";
import {
  getGlobalModsDirectory,
  getLegacyGlobalExtensionsDirectory,
  LEGACY_LETTA_EXTENSIONS_DIR_ENV,
  LETTA_MODS_DIR_ENV,
} from "@/mods/paths";
import { canonicalizeRoot } from "@/sandbox/spec";
import {
  resolveGlobalConfigDir,
  resolveGlobalStateDir,
} from "@/utils/settings-path";
import { extractApplyPatchPaths, extractFilePath } from "./cross-agent-guard";
import {
  isPathWithinRoots,
  resolveAllowedMemoryRoots,
  resolveMemoryTargetPath,
} from "./memory-paths";
import { isWithinRoot } from "./memory-perimeter";

type ToolArgs = Record<string, unknown>;

export const MEMORY_FILE_WRITE_TOOLS = new Set(["Write", "Edit", "ApplyPatch"]);

function writeTargets(canonicalTool: string, toolArgs: ToolArgs): string[] {
  if (canonicalTool === "ApplyPatch") {
    return typeof toolArgs.input === "string"
      ? extractApplyPatchPaths(toolArgs.input)
      : [];
  }
  const filePath = extractFilePath(toolArgs);
  return filePath ? [filePath] : [];
}

export function targetsLettaFiles(
  canonicalTool: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
): boolean {
  const targets = writeTargets(canonicalTool, toolArgs);
  if (!targets.length) return true;
  const roots = new Set([
    resolveGlobalConfigDir(),
    resolveGlobalStateDir(),
    getGlobalModsDirectory(),
    getLegacyGlobalExtensionsDirectory(),
    resolve(workingDirectory, ".letta"),
  ]);
  for (const key of [LETTA_MODS_DIR_ENV, LEGACY_LETTA_EXTENSIONS_DIR_ENV]) {
    const dir = process.env[key]?.trim();
    if (dir) roots.add(resolve(dir));
  }
  const paths = [...roots];
  const realRoots = paths.map(canonicalizeRoot);
  return targets.some((target) => {
    const path = resolveMemoryTargetPath(target, workingDirectory);
    if (!path) return true;
    const real = canonicalizeRoot(path);
    return (
      paths.some((root) => isWithinRoot(path, root)) ||
      realRoots.some((root) => isWithinRoot(real, root))
    );
  });
}

export function isOwnMemoryWrite(
  canonicalTool: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
  agentId?: string,
): boolean {
  if (!MEMORY_FILE_WRITE_TOOLS.has(canonicalTool)) return false;
  const targets = writeTargets(canonicalTool, toolArgs);
  if (targets.length === 0) return false;
  try {
    const { roots } = resolveAllowedMemoryRoots({
      currentAgentId: agentId ?? getCurrentAgentId(),
    });
    const realRoots = roots.map(canonicalizeRoot);
    return targets.every((target) => {
      const resolved = resolveMemoryTargetPath(target, workingDirectory);
      return (
        resolved !== null &&
        isPathWithinRoots(resolved, roots) &&
        isPathWithinRoots(canonicalizeRoot(resolved), realRoots)
      );
    });
  } catch {
    return false;
  }
}
