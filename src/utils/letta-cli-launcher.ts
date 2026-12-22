import * as path from "node:path";

export interface LettaInvocation {
  command: string;
  args: string[];
}

interface ResolveLettaCliLauncherOptions {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  execPath?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
}

export const LETTA_BIN_ARGS_ENV = "LETTA_CODE_BIN_ARGS_JSON";

export function electronRunAsNodeEnv(
  command: string,
  electronExecPath = process.versions.electron ? process.execPath : undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (!electronExecPath) return {};
  const matches =
    platform === "win32"
      ? path.win32.normalize(command).toLowerCase() ===
        path.win32.normalize(electronExecPath).toLowerCase()
      : path.posix.normalize(command) ===
        path.posix.normalize(electronExecPath);
  return matches ? { ELECTRON_RUN_AS_NODE: "1" } : {};
}

function normalizeInvocationCommand(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const wrappedInDoubleQuotes =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  const wrappedInSingleQuotes =
    trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'");

  const normalized =
    wrappedInDoubleQuotes || wrappedInSingleQuotes
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  return normalized || null;
}

function parseInvocationArgs(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    ) {
      return parsed;
    }
  } catch {}
  return [];
}

function resolveEntryScriptPath(
  scriptPath: string,
  cwd: string = process.cwd(),
): string {
  if (!scriptPath) return scriptPath;
  if (path.posix.isAbsolute(scriptPath) || path.win32.isAbsolute(scriptPath)) {
    return scriptPath;
  }
  return path.resolve(cwd, scriptPath);
}

function isDevLettaEntryScript(
  scriptPath: string,
  cwd: string = process.cwd(),
): boolean {
  const normalized = resolveEntryScriptPath(scriptPath, cwd).replaceAll(
    "\\",
    "/",
  );
  return normalized.endsWith("/src/index.ts");
}

export function resolveLettaInvocation(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
  cwd: string = process.cwd(),
): LettaInvocation | null {
  const explicitBin = normalizeInvocationCommand(env.LETTA_CODE_BIN);
  if (explicitBin) {
    return {
      command: explicitBin,
      args: parseInvocationArgs(env[LETTA_BIN_ARGS_ENV]),
    };
  }

  const scriptPath = argv[1] || "";
  if (
    scriptPath.startsWith("/$bunfs/") ||
    /^[a-zA-Z]:[/\\]~BUN[/\\]/i.test(scriptPath)
  ) {
    return { command: execPath, args: [] };
  }

  if (
    argv[0] === execPath &&
    /(?:(?:^|[/\\])letta\.js|[/\\]letta)$/i.test(scriptPath)
  ) {
    return {
      command: execPath,
      args: [resolveEntryScriptPath(scriptPath, cwd)],
    };
  }

  if (scriptPath && isDevLettaEntryScript(scriptPath, cwd)) {
    const resolvedScriptPath = resolveEntryScriptPath(scriptPath, cwd);
    const runtimeName = path.basename(execPath).toLowerCase();
    if (runtimeName.includes("bun")) {
      return {
        command: execPath,
        args: [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "run",
          resolvedScriptPath,
        ],
      };
    }

    return { command: execPath, args: [resolvedScriptPath] };
  }

  return null;
}

export function resolveLettaCliLauncher(
  cliArgs: string[],
  options: ResolveLettaCliLauncherOptions = {},
): LettaInvocation {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();

  const invocation = resolveLettaInvocation(env, argv, execPath, cwd);
  if (invocation) {
    return {
      command: invocation.command,
      args: [...invocation.args, ...cliArgs],
    };
  }

  const currentScript = argv[1] || "";
  const resolvedCurrentScript = resolveEntryScriptPath(currentScript, cwd);

  if (
    currentScript.endsWith(".ts") ||
    (currentScript.endsWith(".js") && platform === "win32")
  ) {
    return {
      command: execPath,
      args: [resolvedCurrentScript, ...cliArgs],
    };
  }

  if (currentScript.endsWith(".js")) {
    return {
      command: resolvedCurrentScript,
      args: cliArgs,
    };
  }

  return {
    command: "letta",
    args: cliArgs,
  };
}
