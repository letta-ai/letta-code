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
import { join, resolve } from "node:path";
import {
  formatBlockedCommandMessage,
  getBlockedCommands,
} from "@/permissions/org-command-policy";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";

export function withCommandPolicyNotice(reminder?: string): string | undefined {
  const entries = getBlockedCommands();
  if (!entries.length) return reminder;
  const commands = entries.map((entry) => entry.command).join(", ");
  return [
    reminder,
    `Organization command policy blocks these commands: ${commands}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function appendClaudePolicy(args: string[], reminder?: string): void {
  const entries = getBlockedCommands();
  if (entries.length)
    args.push(
      "--disallowedTools",
      ...entries.map((entry) => `Bash(${entry.command} *)`),
    );
  const prompt = withCommandPolicyNotice(reminder);
  if (prompt) args.push("--append-system-prompt", prompt);
}

export function withOpenCodePolicy(
  config: string | undefined,
): string | undefined {
  const entries = getBlockedCommands();
  if (!entries.length) return config;
  const parsed: unknown = JSON.parse(config || "{}");
  if (!isRecord(parsed)) throw new Error("Invalid OpenCode configuration");
  const permission =
    typeof parsed.permission === "string"
      ? { "*": parsed.permission }
      : (parsed.permission ?? {});
  if (!isRecord(permission)) throw new Error("Invalid OpenCode permissions");
  const existing = permission.bash;
  const bash: Record<string, unknown> = {
    "*": typeof existing === "string" ? existing : (permission["*"] ?? "allow"),
    ...(isRecord(existing) ? existing : {}),
  };
  for (const { command } of entries) {
    for (const pattern of [command, `${command} *`]) {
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
): Promise<void> {
  const entries = getBlockedCommands();
  if (!entries.length) return;
  const source = resolve(
    env.CODEX_HOME || join(env.HOME || homedir(), ".codex"),
  );
  const rules = entries
    .map((entry) => {
      const pattern = JSON.stringify(entry.command.split(" "));
      const justification = JSON.stringify(formatBlockedCommandMessage(entry));
      return `prefix_rule(pattern=${pattern}, decision="forbidden", justification=${justification})\n`;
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
