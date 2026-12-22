import { access, constants, lstat, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { resolveExecutableSearch } from "@/utils/package-manager-spawn";
import { execShellName, getPreferredUnixShell } from "@/utils/shell-context";
import { singleFlight, waitWithSignal } from "@/utils/single-flight";

const SEP = "\u0000";
type ShellLaunchOptions = {
  login?: boolean;
  env?: NodeJS.ProcessEnv;
  powershellEnvAliases?: string[];
  preservePowerShellExitCode?: boolean;
};

export const STRICT_SHELL_ENV_VAR = "LETTA_BASH_STRICT";
export const STRICT_SHELL_PRELUDE = "set -euo pipefail";
export const POWERSHELL_UTF8_OUTPUT_PREFIX =
  "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
export const POWERSHELL_EXIT_CODE_SUFFIX =
  "\n$__lettaCommandSucceeded = $?; " +
  "if ($__lettaCommandSucceeded) { exit 0 }; " +
  "$__lettaFinalCommand = $null; " +
  "if ($null -ne $__lettaFinalCommandName) { try { $__lettaFinalCommand = $ExecutionContext.InvokeCommand.GetCommand($__lettaFinalCommandName, [System.Management.Automation.CommandTypes]::All) } catch {} }; " +
  "while ($__lettaFinalCommand -is [System.Management.Automation.AliasInfo]) { $__lettaFinalCommand = $__lettaFinalCommand.ResolvedCommand }; " +
  "if (($__lettaFinalCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) -and ($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -ne 0)) { exit $LASTEXITCODE }; " +
  "exit 1";

const POWERSHELL_ENV_ALIASES = [
  "MEMORY_DIR",
  "LETTA_MEMORY_DIR",
  "AGENT_ID",
  "LETTA_AGENT_ID",
  "AGENT_NAME",
  "LETTA_PARENT_AGENT_ID",
  "CONVERSATION_ID",
  "LETTA_CONVERSATION_ID",
  "USER_CWD",
];

const WINDOWS_PWSH_FALLBACK_PATH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const WINDOWS_POWERSHELL_FALLBACK_PATH =
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function systemShellPaths(name: string): string[] {
  if (process.platform === "win32") {
    switch (name) {
      case "cmd":
        return ["C:\\Windows\\System32\\cmd.exe"];
      case "powershell":
        return [WINDOWS_POWERSHELL_FALLBACK_PATH, WINDOWS_PWSH_FALLBACK_PATH];
      case "pwsh":
        return [WINDOWS_PWSH_FALLBACK_PATH, WINDOWS_POWERSHELL_FALLBACK_PATH];
      default:
        return [
          join("C:\\Program Files\\Git\\bin", `${name}.exe`),
          join("C:\\Program Files\\Git\\usr\\bin", `${name}.exe`),
        ];
    }
  }
  if (name === "cmd") return [];
  const binary = name === "powershell" ? "pwsh" : name;
  return ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].map(
    (dir) => join(dir, binary),
  );
}

export async function resolveExecShell(
  shell?: string,
): Promise<string | undefined> {
  const name = execShellName(shell);
  if (!name) return undefined;
  for (const candidate of systemShellPaths(name)) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

function isValidEnvAlias(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function isTruthyEnvValue(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

export function withStrictShellPrelude(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (process.platform === "win32") return command;
  if (!isTruthyEnvValue(env[STRICT_SHELL_ENV_VAR])) return command;
  return `${STRICT_SHELL_PRELUDE}\n${command}`;
}

function pushUnique(
  list: string[][],
  seen: Set<string>,
  entry: string[],
): void {
  if (!entry.length || !entry[0]) return;
  const key = entry.join(SEP);
  if (seen.has(key)) return;
  seen.add(key);
  list.push(entry);
}

function normalizePowerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (
    trimmed.startsWith("&") ||
    trimmed.startsWith('"') ||
    trimmed.startsWith("'")
  ) {
    return trimmed.startsWith("&") ? trimmed : `& ${trimmed}`;
  }
  return trimmed;
}

function prefixPowerShellCommandWithUtf8Output(command: string): string {
  const trimmed = command.trimStart();
  if (trimmed.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)) {
    return command;
  }
  return `${POWERSHELL_UTF8_OUTPUT_PREFIX}${command}`;
}

function stripPowerShellUtf8OutputPrefix(command: string): string {
  const trimmed = command.trimStart();
  if (!trimmed.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)) {
    return command;
  }

  const leadingWhitespace = command.slice(0, command.length - trimmed.length);
  return `${leadingWhitespace}${trimmed.slice(POWERSHELL_UTF8_OUTPUT_PREFIX.length)}`;
}

export function buildPowerShellCommand(
  command: string,
  envAliases: string[] = [],
  preserveExitCode = false,
): string {
  const powerShellCommand = stripPowerShellUtf8OutputPrefix(
    normalizePowerShellCommand(command),
  );
  const aliases = [
    ...new Set([...POWERSHELL_ENV_ALIASES, ...envAliases]),
  ].filter(isValidEnvAlias);
  const aliasPrelude = aliases
    .map((name) => `$${name} = $env:${name}`)
    .join("; ");
  const encodedCommand = Buffer.from(powerShellCommand, "utf16le").toString(
    "base64",
  );
  const exitCodePrefix = preserveExitCode
    ? "$global:LASTEXITCODE = $null; " +
      `$__lettaHookText = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${encodedCommand}')); ` +
      "$__lettaTokens = $null; $__lettaParseErrors = $null; " +
      "$__lettaHookAst = [System.Management.Automation.Language.Parser]::ParseInput($__lettaHookText, [ref]$__lettaTokens, [ref]$__lettaParseErrors); " +
      "$__lettaStatements = $__lettaHookAst.EndBlock.Statements; " +
      "$__lettaFinalStatement = if ($__lettaStatements.Count -gt 0) { $__lettaStatements[$__lettaStatements.Count - 1] } else { $null }; " +
      "$__lettaFinalPipelineElement = if ($__lettaFinalStatement -is [System.Management.Automation.Language.PipelineAst]) { $__lettaFinalStatement.PipelineElements[$__lettaFinalStatement.PipelineElements.Count - 1] } else { $null }; " +
      "$__lettaFinalCommandName = if ($__lettaFinalPipelineElement -is [System.Management.Automation.Language.CommandAst]) { $__lettaFinalPipelineElement.GetCommandName() } else { $null }; "
    : "";
  const exitCodeSuffix = preserveExitCode ? POWERSHELL_EXIT_CODE_SUFFIX : "";
  return prefixPowerShellCommandWithUtf8Output(
    `${aliasPrelude}; ${exitCodePrefix}${powerShellCommand}${exitCodeSuffix}`,
  );
}

function windowsLaunchers(
  command: string,
  envAliases: string[] = [],
  preserveExitCode = false,
): string[][] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  const launchers: string[][] = [];
  const seen = new Set<string>();
  const powerShellCommand = buildPowerShellCommand(
    trimmed,
    envAliases,
    preserveExitCode,
  );

  pushUnique(launchers, seen, [
    "pwsh",
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    WINDOWS_PWSH_FALLBACK_PATH,
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    "powershell",
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    WINDOWS_POWERSHELL_FALLBACK_PATH,
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);

  pushUnique(launchers, seen, ["cmd.exe", "/d", "/s", "/c", trimmed]);

  return launchers;
}

function shellCommandFlag(shellName: string, login: boolean): string {
  if (!login) return "-c";
  const normalized = shellName.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("bash") || normalized.includes("zsh")) {
    return "-lc";
  }
  return "-c";
}

function pathEnvValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

function pathExtValue(env: NodeJS.ProcessEnv): string {
  return env.PATHEXT ?? env.PathExt ?? ".COM;.EXE;.BAT;.CMD";
}

function hasPathSeparator(executable: string): boolean {
  return executable.includes("/") || executable.includes("\\");
}

function hasFileExtension(executable: string): boolean {
  const basename = executable.split(/[\\/]/).pop() ?? executable;
  return /\.[^.]+$/.test(basename);
}

async function shellCandidateExists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch {
    return false;
  }
}

const cachedShellNames = new Map<string, { stamp: string; name?: string }>();
const pendingShellPaths = new Map<string, Promise<string | null>>();

async function findWindowsShell(
  executable: string,
  directories: string[],
  extensions: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (isAbsolute(executable) || hasPathSeparator(executable)) {
    return (await shellCandidateExists(executable)) ? executable : null;
  }
  const names = [executable];
  if (!hasFileExtension(executable)) {
    for (const extension of extensions.split(";").filter(Boolean)) {
      names.push(executable + extension);
    }
  }
  for (const dir of directories) {
    if (!dir) continue;
    signal.throwIfAborted();
    const key = JSON.stringify([resolve(dir), names]);
    const info = await stat(dir, { bigint: true }).catch(() => null);
    const stamp =
      info &&
      [info.dev, info.ino, info.mode, info.mtimeNs, info.ctimeNs].join(":");
    const cached = cachedShellNames.get(key);
    if (stamp && cached?.stamp === stamp) {
      if (cached.name) return join(dir, cached.name);
      continue;
    }
    let match: string | undefined;
    for (const name of names) {
      signal.throwIfAborted();
      if (await shellCandidateExists(join(dir, name))) {
        match = name;
        break;
      }
    }
    if (stamp) {
      if (cachedShellNames.size >= 128) {
        const oldest = cachedShellNames.keys().next().value;
        if (oldest !== undefined) cachedShellNames.delete(oldest);
      }
      cachedShellNames.set(key, { stamp, name: match });
    }
    if (match) return join(dir, match);
  }
  return null;
}

export async function selectAvailableShellLauncher(
  launchers: string[][],
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): Promise<string[] | undefined> {
  if (platform !== "win32") return launchers[0];

  const cwd = process.cwd();
  const searchPath = pathEnvValue(env);
  const extensions = pathExtValue(env);
  const { directories } = resolveExecutableSearch(
    { PATH: searchPath },
    cwd,
    platform,
  );
  for (const launcher of launchers) {
    const executable = launcher[0];
    if (!executable) continue;

    const key = JSON.stringify([executable, searchPath, extensions, cwd]);
    const resolvedExecutable = await singleFlight(
      pendingShellPaths,
      key,
      () => {
        const signal = AbortSignal.timeout(2000);
        return waitWithSignal(
          findWindowsShell(executable, directories, extensions, signal),
          signal,
        );
      },
    );
    if (resolvedExecutable) {
      return [resolvedExecutable, ...launcher.slice(1)];
    }
  }

  return launchers.at(-1);
}

function unixLaunchers(command: string, login: boolean): string[][] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  const launchers: string[][] = [];
  const seen = new Set<string>();

  const preferredShell = getPreferredUnixShell(process.env, process.platform);
  pushUnique(launchers, seen, [
    preferredShell,
    shellCommandFlag(preferredShell, login),
    trimmed,
  ]);

  const envShell = process.env.SHELL?.trim();
  if (envShell) {
    pushUnique(launchers, seen, [
      envShell,
      shellCommandFlag(envShell, login),
      trimmed,
    ]);
  }

  const defaults: string[][] =
    process.platform === "darwin"
      ? [
          ["/bin/zsh", shellCommandFlag("/bin/zsh", login), trimmed],
          ["bash", shellCommandFlag("bash", login), trimmed],
          ["/bin/bash", shellCommandFlag("/bin/bash", login), trimmed],
          ["/usr/bin/bash", shellCommandFlag("/usr/bin/bash", login), trimmed],
          ["/bin/sh", shellCommandFlag("/bin/sh", login), trimmed],
          ["/bin/ash", shellCommandFlag("/bin/ash", login), trimmed],
          ["/usr/bin/env", "zsh", shellCommandFlag("zsh", login), trimmed],
          ["/usr/bin/env", "bash", shellCommandFlag("bash", login), trimmed],
          ["/usr/bin/env", "sh", shellCommandFlag("sh", login), trimmed],
          ["/usr/bin/env", "ash", shellCommandFlag("ash", login), trimmed],
        ]
      : [
          ["/bin/bash", shellCommandFlag("/bin/bash", login), trimmed],
          ["/usr/bin/bash", shellCommandFlag("/usr/bin/bash", login), trimmed],
          ["/bin/zsh", shellCommandFlag("/bin/zsh", login), trimmed],
          ["/bin/sh", shellCommandFlag("/bin/sh", login), trimmed],
          ["/bin/ash", shellCommandFlag("/bin/ash", login), trimmed],
          ["/usr/bin/env", "bash", shellCommandFlag("bash", login), trimmed],
          ["/usr/bin/env", "zsh", shellCommandFlag("zsh", login), trimmed],
          ["/usr/bin/env", "sh", shellCommandFlag("sh", login), trimmed],
          ["/usr/bin/env", "ash", shellCommandFlag("ash", login), trimmed],
        ];
  for (const entry of defaults) {
    pushUnique(launchers, seen, entry);
  }
  return launchers;
}

export function buildShellLaunchers(
  command: string,
  options?: ShellLaunchOptions,
): string[][] {
  const login = options?.login ?? false;
  const commandToRun = withStrictShellPrelude(command, options?.env);
  return process.platform === "win32"
    ? windowsLaunchers(
        commandToRun,
        options?.powershellEnvAliases,
        options?.preservePowerShellExitCode,
      )
    : unixLaunchers(commandToRun, login);
}
