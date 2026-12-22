import { getExecSessionTty } from "@/tools/impl/exec-command";
import { execShellName } from "@/utils/shell-context";
import { isShellToolName } from "./canonical";

type ToolArgs = Record<string, unknown>;

export function writeStdinCommandLines(chars: unknown): string[] {
  if (typeof chars !== "string") return [];
  return chars
    .split(/\r\n|\r|\n/)
    .map((line) =>
      [...line]
        .filter((char) => char === "\t" || (char >= " " && char !== "\x7f"))
        .join("")
        .trim()
        .replace(/^:?!+/, "")
        .trim(),
    )
    .filter(Boolean);
}

export function extraShellRuleCommands(
  toolName: string,
  toolArgs: ToolArgs,
): string[] {
  if (toolName === "write_stdin") return writeStdinCommandLines(toolArgs.chars);
  const name = execShellName(toolArgs.shell);
  return name ? [name] : [];
}

export function hasInteractiveStdinInput(toolArgs: ToolArgs): boolean {
  const chars = toolArgs.chars;
  if (typeof chars !== "string" || chars === "") return false;
  return (
    chars !== "\u0003" ||
    getExecSessionTty(String(toolArgs.session_id)) !== false
  );
}

export function skipsShellAutoAllow(toolArgs: ToolArgs): boolean {
  return toolArgs.tty === true;
}

export function hasShellRule(patterns: readonly string[] | undefined): boolean {
  return (patterns ?? []).some((pattern) => {
    const name = pattern.match(/^([^(]+)/)?.[1]?.trim();
    return name !== undefined && isShellToolName(name);
  });
}
