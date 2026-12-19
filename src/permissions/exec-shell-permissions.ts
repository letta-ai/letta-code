import { isShellToolName } from "./canonical";

type ToolArgs = Record<string, unknown>;

const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

function explicitShell(toolArgs: ToolArgs): string | null {
  const shell = typeof toolArgs.shell === "string" ? toolArgs.shell.trim() : "";
  return shell || null;
}

function shellNames(shell: string): string[] {
  const base = shell.split(/[\\/]/).pop() || shell;
  const bare = base.replace(/\.exe$/i, "");
  return [...new Set([shell, base, bare])];
}

function isPosixShell(shell: string): boolean {
  return shellNames(shell).some((name) => POSIX_SHELLS.has(name));
}

function hasNonPosixShell(toolArgs: ToolArgs): boolean {
  const shell = explicitShell(toolArgs);
  return shell !== null && !isPosixShell(shell);
}

export function shellPermissionCommand(
  command: string,
  toolArgs: ToolArgs,
): string {
  const shell = explicitShell(toolArgs);
  return shell && !isPosixShell(shell) ? `${shell} ${command}` : command;
}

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
  const shell = explicitShell(toolArgs);
  if (!shell) return [];
  const names = shellNames(shell);
  if (isPosixShell(shell)) return names;
  const cmd = typeof toolArgs.cmd === "string" ? toolArgs.cmd : "";
  return [...new Set(names.flatMap((name) => [name, `${name} ${cmd}`]))];
}

export function hasInteractiveStdinInput(toolArgs: ToolArgs): boolean {
  const chars = toolArgs.chars;
  return typeof chars === "string" && chars !== "" && chars !== "\u0003";
}

export function skipsShellAutoAllow(toolArgs: ToolArgs): boolean {
  return toolArgs.tty === true || hasNonPosixShell(toolArgs);
}

export function hasShellRule(patterns: readonly string[] | undefined): boolean {
  return (patterns ?? []).some((pattern) => {
    const name = pattern.match(/^([^(]+)/)?.[1]?.trim();
    return name !== undefined && isShellToolName(name);
  });
}
