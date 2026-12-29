import { resolve, win32 } from "node:path";
import { expandFilePath } from "@/utils/file-path";
import { canonicalToolName } from "./canonical";
import { evaluateCommandPolicyWriteGuard } from "./command-policy-write-guard";
import { extractApplyPatchPaths } from "./cross-agent-guard";
import { expandPathArgs } from "./file-path-args";
import { isWindowsContext } from "./matcher";
import { hasOrgPolicyRules, isProtectedConfigPath } from "./org-config-policy";
import {
  FILE_POLICY_DENIAL,
  filePolicyRules,
  getBlockedPaths,
  isPathBlocked,
} from "./org-file-policy";
import {
  extractShellDenyCandidates,
  tokenizeShell,
} from "./shell-command-normalization";

type ToolArgs = Record<string, unknown>;

function shellPaths(args: ToolArgs, cwd: string): string[] {
  const base =
    typeof args.workdir === "string" ? expandFilePath(args.workdir, cwd) : cwd;
  const paths = new Set([base]);
  for (const input of [args.command, args.cmd, args.chars, args.shell]) {
    const scripts =
      typeof input === "string"
        ? extractShellDenyCandidates(input)
        : Array.isArray(input)
          ? input
          : [];
    let directory = base;
    for (const script of scripts) {
      if (typeof script !== "string") continue;
      const words = tokenizeShell(script, process.platform === "win32");
      for (const word of words) {
        for (const part of new Set([
          word,
          ...word.split(/[<>=;|&()'`",\s]+/),
        ])) {
          if (!part) continue;
          paths.add(expandFilePath(part, directory));
        }
      }
      if (words[0] === "cd" && words[1])
        directory = expandFilePath(words[1], directory);
    }
  }
  return [...paths];
}

function targets(tool: string, args: ToolArgs, cwd: string): string[] {
  if (tool === "ApplyPatch")
    return typeof args.input === "string"
      ? extractApplyPatchPaths(args.input)
      : [];
  if (tool === "Bash" || tool === "Monitor") return shellPaths(args, cwd);
  if (tool === "TrustWorkspace" || tool === "ExitWorktree") return [cwd];
  const paths = [
    args.file_path,
    args.path,
    args.notebook_path,
    args.dir_path,
    typeof args.repo_path === "string" ? args.repo_path.trim() : undefined,
    args.scriptPath,
    typeof args.media === "string" ? args.media.trim() : undefined,
    ...(Array.isArray(args.file_paths) ? args.file_paths : []),
  ];
  if (tool === "EnterWorktree" && !args.repo_path) paths.push(cwd);
  if (["Glob", "Grep", "ListDir"].includes(tool)) {
    const base =
      typeof args.path === "string" ? expandFilePath(args.path, cwd) : cwd;
    paths.push(base);
    if (tool === "Glob" && typeof args.pattern === "string")
      paths.push(resolve(base, args.pattern));
  }
  return paths.filter(
    (path): path is string => typeof path === "string" && path.length > 0,
  );
}

export function evaluateFilePolicyGuard(
  toolName: string,
  args: ToolArgs,
  cwd: string,
) {
  const tool = canonicalToolName(toolName);
  const write = tool === "Write" || tool === "Edit" || tool === "ApplyPatch";
  if (!getBlockedPaths().length && !(write && hasOrgPolicyRules())) return null;
  const paths = targets(tool, args, cwd);
  if (!paths.length) return null;
  const windows = isWindowsContext(cwd);
  const rules = filePolicyRules(windows);

  for (const path of paths) {
    const resolved = windows ? win32.resolve(cwd, path) : resolve(cwd, path);
    const expanded = expandFilePath(path, cwd);
    if (
      (write &&
        (isProtectedConfigPath(resolved) ||
          (expanded !== resolved && isProtectedConfigPath(expanded)))) ||
      isPathBlocked(resolved, rules) ||
      (expanded !== resolved && isPathBlocked(expanded, rules))
    ) {
      return {
        decision: "deny" as const,
        matchedRule: "organization-file-policy",
        reason: FILE_POLICY_DENIAL,
      };
    }
  }
  return null;
}

export function checkedPathArgs(
  tool: string,
  args: ToolArgs,
  cwd: string,
): ToolArgs {
  const expanded = expandPathArgs(tool, args, cwd);
  const denial =
    evaluateFilePolicyGuard(tool, expanded, cwd) ??
    evaluateCommandPolicyWriteGuard(tool, expanded, cwd);
  if (denial) throw new Error(denial.reason);
  return expanded;
}
