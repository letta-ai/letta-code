import { parsePatch } from "@/tools/impl/apply-patch";
import { expandFilePath } from "@/utils/file-path";
import { extractApplyPatchPaths, extractFilePath } from "./cross-agent-guard";
import { matchesFilePattern, matchesToolPattern } from "./matcher";

type ToolArgs = Record<string, unknown>;

export function patchRuleMatcher(input: unknown, workingDirectory: string) {
  const paths =
    typeof input === "string"
      ? extractApplyPatchPaths(input).map((path) =>
          expandFilePath(path, workingDirectory),
        )
      : [];
  let valid: boolean | undefined;
  return (pattern: string, guard: boolean) => {
    const open = pattern.indexOf("(");
    if (open < 0 || pattern.slice(open) === "()") {
      return matchesToolPattern("ApplyPatch", pattern);
    }
    const tool = pattern.slice(0, open);
    if (!["Write", "Edit", "ApplyPatch", "apply_patch"].includes(tool))
      return false;
    const matches = (path: string) =>
      matchesFilePattern(`${tool}(${path})`, pattern, workingDirectory);
    if (guard) return paths.some(matches);
    if (!paths.length || !paths.every(matches) || typeof input !== "string")
      return false;
    if (valid === undefined) {
      try {
        valid = parsePatch(input).length > 0;
      } catch {
        valid = false;
      }
    }
    return valid;
  };
}

export function buildPermissionQuery(
  toolName: string,
  toolArgs: ToolArgs,
): string {
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
    case "Glob":
    case "Grep":
    case "ListDir": {
      const filePath = extractFilePath(toolArgs);
      return filePath ? `${toolName}(${filePath})` : toolName;
    }

    case "Bash":
    case "exec_command": {
      const command =
        typeof toolArgs.cmd === "string"
          ? toolArgs.cmd
          : typeof toolArgs.command === "string"
            ? toolArgs.command
            : Array.isArray(toolArgs.command)
              ? toolArgs.command.join(" ")
              : "";
      return `Bash(${command})`;
    }
    case "write_stdin":
      return "Bash(write_stdin)";

    default:
      return toolName;
  }
}
