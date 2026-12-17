import { resolve } from "node:path";
import { canonicalizeRoot } from "@/sandbox/spec";
import { expandFilePath } from "@/utils/file-path";
import { canonicalToolName } from "./canonical";
import { extractApplyPatchPaths, extractFilePath } from "./cross-agent-guard";
import { isWithinRoot } from "./memory-perimeter";
import { getCommandPolicyReadonlyRoots } from "./org-command-policy";

type ToolArgs = Record<string, unknown>;

function isApplyPatchTool(toolName: string): boolean {
  return (
    toolName === "apply_patch" || canonicalToolName(toolName) === "ApplyPatch"
  );
}

function isCommandPolicyWriteTool(toolName: string): boolean {
  const canonical = canonicalToolName(toolName);
  return (
    canonical === "Write" || canonical === "Edit" || isApplyPatchTool(toolName)
  );
}

function writeTargets(toolName: string, toolArgs: ToolArgs): string[] {
  if (isApplyPatchTool(toolName)) {
    return typeof toolArgs.input === "string"
      ? extractApplyPatchPaths(toolArgs.input)
      : [];
  }
  const filePath = extractFilePath(toolArgs);
  return filePath ? [filePath] : [];
}

export function evaluateCommandPolicyWriteGuard(
  toolName: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): { matchedRule: "organization-command-policy"; reason: string } | null {
  if (!isCommandPolicyWriteTool(toolName)) return null;
  const roots = getCommandPolicyReadonlyRoots(env).map((root) =>
    canonicalizeRoot(root),
  );
  for (const raw of writeTargets(toolName, toolArgs)) {
    const expanded = expandFilePath(raw, workingDirectory, env);
    const resolved = resolve(
      workingDirectory,
      expanded.trim() ? expanded : raw,
    );
    const real = canonicalizeRoot(resolved);
    if (
      roots.some(
        (root) => isWithinRoot(real, root) || isWithinRoot(resolved, root),
      )
    ) {
      return {
        matchedRule: "organization-command-policy",
        reason: "Blocked write to organization command policy artifacts",
      };
    }
  }
  return null;
}
