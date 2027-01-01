import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { COMMAND_POLICY_HOOK_SUBCOMMAND } from "@/permissions/command-policy-hook";
import {
  formatBlockedCommandMessage,
  getBlockedCommands,
} from "@/permissions/org-command-policy";
import {
  filePolicyRules,
  getBlockedPaths,
} from "@/permissions/org-file-policy";
import { resolveDeniedExecutables } from "@/sandbox/executable-paths";
import { SANDBOX_SCRATCH_DIR_ENV } from "@/sandbox/spec";
import {
  electronRunAsNodeEnv,
  resolveLettaCliLauncher,
} from "@/utils/letta-cli-launcher";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";

function quoteShellArg(arg: string, platform = process.platform): string {
  if (platform === "win32") {
    return `"${arg.replaceAll('"', '\\"')}"`;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function buildClaudePolicyHookCommand(
  options: Parameters<typeof resolveLettaCliLauncher>[1] = {},
): string {
  const platform = options.platform ?? process.platform;
  const launcher = resolveLettaCliLauncher(
    [COMMAND_POLICY_HOOK_SUBCOMMAND],
    options,
  );
  const parts = [launcher.command, ...launcher.args].map((part) =>
    quoteShellArg(part, platform),
  );
  const electronEnv = electronRunAsNodeEnv(
    launcher.command,
    undefined,
    platform,
  );
  const prefix =
    platform !== "win32" && electronEnv.ELECTRON_RUN_AS_NODE
      ? "ELECTRON_RUN_AS_NODE=1 "
      : "";
  return `${prefix}${parts.join(" ")}`;
}

export async function resolveBlockedExecutableMap(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<Map<string, string[]>> {
  const entries = getBlockedCommands();
  const names = [
    ...new Set(
      entries.map((entry) => entry.command.split(" ")[0] ?? "").filter(Boolean),
    ),
  ];
  const map = new Map<string, string[]>();
  if (!names.length) return map;
  const shimRoot = join(
    process.env[SANDBOX_SCRATCH_DIR_ENV] || resolveGlobalConfigDir(),
    "command-shims",
  );
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const rawPath = env[pathKey] ?? process.env.PATH ?? "";
  const filteredPath = rawPath
    .split(delimiter)
    .filter((dir) => dir && dirname(dir) !== shimRoot)
    .join(delimiter);
  const cleanEnv = { ...env, [pathKey]: filteredPath };
  const { deniedExecutablePaths = [] } = await resolveDeniedExecutables(
    names,
    cleanEnv,
    cwd,
    shimRoot,
  );
  for (const name of names) {
    const paths = new Set<string>();
    for (const item of deniedExecutablePaths) {
      if (basename(item.path) === name) {
        paths.add(item.path);
        paths.add(item.target);
      }
    }
    if (paths.size) map.set(name, [...paths].sort());
  }
  return map;
}

export function withCommandPolicyNotice(reminder?: string): string | undefined {
  const entries = getBlockedCommands();
  const paths = getBlockedPaths().map((entry) => entry.path);
  if (!entries.length && !paths.length) return reminder;
  const commands = entries.map((entry) => entry.command).join(", ");
  return [
    reminder,
    commands &&
      `Organization command policy blocks these commands: ${commands}.`,
    paths.length > 0 &&
      `Organization file policy prohibits reading, writing, listing or searching these paths and their descendants: ${JSON.stringify(paths)}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function appendClaudePolicy(
  args: string[],
  reminder?: string,
  options?: {
    resolvedExecutables?: ReadonlyMap<string, readonly string[]>;
    thinkingSummaries?: boolean;
  },
): void {
  const entries = getBlockedCommands();
  const rules = filePolicyRules();
  const settings: Record<string, unknown> = {};
  if (options?.thinkingSummaries) settings.showThinkingSummaries = true;
  if (entries.length || rules.length) {
    const disallowed = new Set<string>();
    for (const { pattern, absolute } of rules) {
      const path = absolute
        ? `/${pattern}`
        : `**/${pattern.replace(/^\*\*\//, "")}`;
      for (const tool of [
        "Read",
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
      ]) {
        disallowed.add(`${tool}(${path})`);
        disallowed.add(`${tool}(${path}/**)`);
      }
    }
    for (const entry of entries) {
      const [exe = "", ...rest] = entry.command.split(" ");
      disallowed.add(`Bash(${entry.command})`);
      disallowed.add(`Bash(${entry.command} *)`);
      for (const resolvedPath of options?.resolvedExecutables?.get(exe) ?? []) {
        const full = rest.length
          ? `${resolvedPath} ${rest.join(" ")}`
          : resolvedPath;
        disallowed.add(`Bash(${full})`);
        disallowed.add(`Bash(${full} *)`);
      }
    }
    args.push("--disallowedTools", ...disallowed);
    settings.hooks = {
      PreToolUse: [
        {
          matcher: rules.length
            ? "Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep|LS"
            : "Bash|Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: buildClaudePolicyHookCommand() }],
        },
      ],
    };
  }
  if (Object.keys(settings).length)
    args.push("--settings", JSON.stringify(settings));
  const prompt = withCommandPolicyNotice(reminder);
  if (prompt) args.push("--append-system-prompt", prompt);
}

export async function withOpenCodePolicy(
  config: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  const entries = getBlockedCommands();
  const rules = filePolicyRules();
  if (!entries.length && !rules.length) return config;
  const parsed: unknown = JSON.parse(config || "{}");
  if (!isRecord(parsed)) throw new Error("Invalid OpenCode configuration");
  const permission =
    typeof parsed.permission === "string"
      ? { "*": parsed.permission }
      : (parsed.permission ?? {});
  if (!isRecord(permission)) throw new Error("Invalid OpenCode permissions");
  for (const tool of rules.length ? ["read", "edit"] : []) {
    const existing = permission[tool];
    const deny: Record<string, unknown> = {
      ...(typeof existing === "string" ? { "*": existing } : {}),
      ...(isRecord(existing) ? existing : {}),
    };
    for (const { pattern, absolute } of rules) {
      const base = pattern.replace(/^\*\*\//, "");
      for (const path of absolute ? [pattern] : [base, `*/${base}`]) {
        for (const key of [path, `${path}/*`]) {
          delete deny[key];
          deny[key] = "deny";
        }
      }
    }
    delete permission[tool];
    permission[tool] = deny;
  }
  if (!entries.length) return JSON.stringify({ ...parsed, permission });
  const existing = permission.bash;
  const bash: Record<string, unknown> = {
    "*": typeof existing === "string" ? existing : (permission["*"] ?? "allow"),
    ...(isRecord(existing) ? existing : {}),
  };
  const resolved = await resolveBlockedExecutableMap(env, cwd);
  for (const { command } of entries) {
    const [exe = "", ...rest] = command.split(" ");
    const resolvedPatterns = (resolved.get(exe) ?? []).flatMap((path) => {
      const full = rest.length ? `${path} ${rest.join(" ")}` : path;
      return [full, `${full} *`];
    });
    for (const pattern of [
      command,
      `${command} *`,
      `*/${command}`,
      `*/${command} *`,
      ...resolvedPatterns,
    ]) {
      delete bash[pattern];
      bash[pattern] = "deny";
    }
  }
  return JSON.stringify({ ...parsed, permission: { ...permission, bash } });
}

const ruleName = "org-command-policy.rules";

async function linkEntries(from: string, to: string, userRules = false) {
  const files = await readdir(from, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  await Promise.all(
    files.map(async (file) => {
      if (!userRules && file.name === "rules") return;
      const source = join(from, file.name);
      const destination = join(
        to,
        userRules && file.name === ruleName ? `user-${ruleName}` : file.name,
      );
      const type = file.isDirectory()
        ? process.platform === "win32"
          ? "junction"
          : "dir"
        : "file";
      try {
        await symlink(source, destination, type);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          type === "file" &&
          process.platform === "win32" &&
          code === "EPERM"
        ) {
          await link(source, destination).catch(
            (err: NodeJS.ErrnoException) => {
              if (err.code !== "EEXIST") throw err;
            },
          );
        } else if (code !== "EEXIST") throw error;
      }
    }),
  );
}

export async function prepareCodexPolicyHome(
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): Promise<void> {
  const entries = getBlockedCommands();
  if (!entries.length) return;
  const source = resolve(
    env.CODEX_HOME || join(env.HOME || homedir(), ".codex"),
  );
  const resolved = await resolveBlockedExecutableMap(env, cwd);
  const rules = entries
    .flatMap((entry) => {
      const [exe = "", ...rest] = entry.command.split(" ");
      const justification = JSON.stringify(formatBlockedCommandMessage(entry));
      const prefixes = [exe, ...(resolved.get(exe) ?? [])];
      return prefixes.map((prefix) => {
        const pattern = JSON.stringify([prefix, ...rest]);
        return `prefix_rule(pattern=${pattern}, decision="forbidden", justification=${justification})\n`;
      });
    })
    .join("");
  const digest = createHash("sha256")
    .update(JSON.stringify([source, rules]))
    .digest("hex");
  const home = join(resolveGlobalConfigDir(), "codex-policy-home", digest);
  const dir = join(home, "rules");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await Promise.all([
    linkEntries(source, home),
    linkEntries(join(source, "rules"), dir, true),
  ]);
  const temp = join(dir, randomUUID());
  try {
    await writeFile(temp, rules, { mode: 0o600, flag: "wx" });
    await rename(temp, join(dir, ruleName));
  } finally {
    await rm(temp, { force: true });
  }
  env.CODEX_HOME = home;
}
