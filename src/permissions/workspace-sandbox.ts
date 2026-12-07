import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { RuntimeWorkspaceSandbox } from "@/runtime-context";
import type { SandboxAvailability } from "@/sandbox/availability";
import { canonicalizeRoot } from "@/sandbox/spec";
import { expandFilePath } from "@/utils/file-path";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { canonicalToolName, isShellToolName } from "./canonical";
import { extractApplyPatchPaths, extractFilePath } from "./cross-agent-guard";
import {
  getCrossAgentDeniedRoots,
  isWithinRoot,
  resolveEffectiveHomeDir,
} from "./memory-perimeter";

type ToolArgs = Record<string, unknown>;

export interface WorkspaceSandboxInput {
  root: string;
  isolationRoot: string;
}

interface WorkspaceSandboxGuardOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const ENV_PREFIX_PATTERN =
  /^(?:~(?:\/|$)|\$(?:HOME|LETTA_CONFIG_DIR|PWD)(?:\/|$)|\$\{(?:HOME|LETTA_CONFIG_DIR|PWD)\}(?:\/|$))/;

function isApplyPatchTool(toolName: string): boolean {
  return (
    toolName === "apply_patch" || canonicalToolName(toolName) === "ApplyPatch"
  );
}

function isRecursivePathTool(toolName: string): boolean {
  const canonical = canonicalToolName(toolName);
  return (
    canonical === "Glob" ||
    canonical === "Grep" ||
    canonical === "LS" ||
    canonical === "ListDir" ||
    toolName === "list_dir" ||
    toolName === "grep_files"
  );
}

export function resolveWorkspaceSandbox(
  input: WorkspaceSandboxInput,
  options: { availability: SandboxAvailability },
): RuntimeWorkspaceSandbox {
  if (!isAbsolute(input.root) || !isAbsolute(input.isolationRoot)) {
    throw new Error("workspace sandbox paths must be absolute");
  }
  const root = canonicalizeRoot(input.root);
  const isolationRoot = canonicalizeRoot(input.isolationRoot);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("workspace sandbox root must be an existing directory");
  }
  if (!statSync(isolationRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(
      "workspace sandbox isolation root must be an existing directory",
    );
  }
  if (root === isolationRoot || !root.startsWith(`${isolationRoot}/`)) {
    throw new Error("workspace sandbox root must be inside its isolation root");
  }
  if (!options.availability.backend) {
    throw new Error(
      `workspace sandbox requires a kernel sandbox backend (${options.availability.reason})`,
    );
  }
  return { root, isolationRoot };
}

function expandGuardPath(
  rawPath: string,
  workingDirectory: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  const trimmed = rawPath.trim();
  const unquoted =
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
      ? trimmed.slice(1, -1)
      : trimmed;
  if (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(unquoted)) {
    return unquoted;
  }
  const expansionEnv: NodeJS.ProcessEnv = {
    ...env,
    HOME: homeDir,
    PWD: env.PWD?.trim() || workingDirectory,
    LETTA_CONFIG_DIR:
      env.LETTA_CONFIG_DIR?.trim() || resolveGlobalConfigDir(env, homeDir),
  };
  return expandFilePath(unquoted, workingDirectory, expansionEnv, homeDir);
}

function targetPaths(
  toolName: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (isShellToolName(toolName)) return [];
  const rawPaths: string[] = [];
  if (isApplyPatchTool(toolName)) {
    if (typeof toolArgs.input === "string") {
      rawPaths.push(...extractApplyPatchPaths(toolArgs.input));
    }
  } else {
    const filePath = extractFilePath(toolArgs)?.trim();
    if (filePath) {
      rawPaths.push(filePath);
    } else if (isRecursivePathTool(toolName)) {
      rawPaths.push(workingDirectory);
    }
    const canonical = canonicalToolName(toolName);
    if (
      (canonical === "Glob" || canonical === "Grep") &&
      typeof toolArgs.pattern === "string" &&
      (isAbsolute(toolArgs.pattern) ||
        (canonical === "Glob" &&
          ENV_PREFIX_PATTERN.test(toolArgs.pattern.trim())))
    ) {
      rawPaths.push(toolArgs.pattern);
    }
  }
  return rawPaths.map((rawPath) => {
    const expanded = expandGuardPath(rawPath, workingDirectory, env, homeDir);
    return canonicalizeRoot(
      isAbsolute(expanded) ? expanded : resolve(workingDirectory, expanded),
    );
  });
}

function isWriteTool(toolName: string): boolean {
  return (
    ["Write", "Edit"].includes(canonicalToolName(toolName)) ||
    isApplyPatchTool(toolName)
  );
}

export interface WorkspaceSandboxGuardResult {
  matchedRule: "workspace sandbox";
  reason: string;
}

export function evaluateWorkspaceSandboxGuard(
  toolName: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
  sandbox?: RuntimeWorkspaceSandbox,
  options: WorkspaceSandboxGuardOptions = {},
): WorkspaceSandboxGuardResult | null {
  if (!sandbox || isShellToolName(toolName)) return null;
  const env = options.env ?? process.env;
  const homeDir = resolveEffectiveHomeDir({ env, homeDir: options.homeDir });
  const workspaceRoot = canonicalizeRoot(sandbox.root);
  const isolationRoot = canonicalizeRoot(sandbox.isolationRoot);
  const deniedRoots = [
    ...new Set([isolationRoot, ...getCrossAgentDeniedRoots({ env, homeDir })]),
  ];
  const paths = targetPaths(toolName, toolArgs, workingDirectory, env, homeDir);
  const recursive = isRecursivePathTool(toolName);
  const writeTool = isWriteTool(toolName);

  for (const path of paths) {
    const insideWorkspace = isWithinRoot(path, workspaceRoot);
    const entersDeniedTree = deniedRoots.some((deniedRoot) => {
      const deniedInsideWorkspace =
        deniedRoot !== workspaceRoot && isWithinRoot(deniedRoot, workspaceRoot);
      if (isWithinRoot(path, deniedRoot)) {
        return !insideWorkspace || deniedInsideWorkspace;
      }
      return !insideWorkspace && recursive && isWithinRoot(deniedRoot, path);
    });
    if ((writeTool && !insideWorkspace) || entersDeniedTree) {
      return {
        matchedRule: "workspace sandbox",
        reason: `Permission denied by workspace sandbox: ${path} is outside ${workspaceRoot}`,
      };
    }
  }
  return null;
}
