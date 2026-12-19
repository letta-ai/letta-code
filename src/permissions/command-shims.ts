import { createHash } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { SANDBOX_SCRATCH_DIR_ENV } from "@/sandbox/spec";
import { ensureShim } from "@/utils/publish-shim";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import {
  type BlockedCommand,
  formatBlockedCommandMessage,
  getBlockedCommands,
  globalOptionsWithValue,
} from "./org-command-policy";

function posixBlock(entry: BlockedCommand) {
  const message = formatBlockedCommandMessage(entry).replaceAll("'", "'\\''");
  return `printf '%s\\n' '${message}' >&2\nexit 126`;
}

function posixShim(exe: string, entries: BlockedCommand[]) {
  const whole = entries.find((e) => e.command === exe);
  if (whole) return `#!/bin/sh\n${posixBlock(whole)}\n`;
  const checks = entries.map((entry) => {
    const words = entry.command.split(" ").slice(1);
    const matches = words.map((word, i) => {
      const pattern = word.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
      return `case "\${${i + 1}-}" in ${pattern}) ;; *) return ;; esac`;
    });
    return `check_prefix() {\n${matches.join("\n")}\n${posixBlock(entry)}\n}\ncheck_prefix "$@"`;
  });
  return `#!/bin/sh
check_command() {
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    ${globalOptionsWithValue.join("|")}) shift; if [ "$#" -gt 0 ]; then shift; fi ;;
    -*) shift ;;
    *) break ;;
  esac
done
${checks.join("\n")}
}
check_command "$@"
shim=\${0%/*}
rest=:$PATH:
while :; do
  case "$rest" in
    *:"$shim":*) rest=\${rest%%:"$shim":*}:\${rest#*:"$shim":} ;;
    *) break ;;
  esac
done
PATH=\${rest#:}
PATH=\${PATH%:}
export PATH
exec ${exe} "$@"
`;
}

function windowsBlock(entry: BlockedCommand) {
  const message = formatBlockedCommandMessage(entry)
    .replace(/[\r\n]/g, " ")
    .replaceAll("%", "%%")
    .replace(/[&|<>()^"]/g, "^$&");
  return [`>&2 echo ${message}`, "exit /b 126"];
}

function windowsShim(exe: string, entries: BlockedCommand[]) {
  const whole = entries.find((e) => e.command === exe);
  const lines = ["@echo off", "setlocal DisableDelayedExpansion"];
  if (whole) lines.push(...windowsBlock(whole));
  else {
    lines.push(
      ":flags",
      'if "%~1"=="--" goto endflags',
      ...globalOptionsWithValue.map((flag) => `if "%~1"=="${flag}" goto value`),
      'set "arg=%~1"',
      'if not "%arg:~0,1%"=="-" goto prefixes',
      "shift",
      "goto flags",
      ":value",
      "shift",
      "shift",
      "goto flags",
      ":endflags",
      "shift",
      ":prefixes",
    );
    const pending = [{ rules: entries, depth: 1 }];
    for (const [id, { rules, depth }] of pending.entries()) {
      if (id) lines.push(`:match${id}`, "shift");
      const block = rules.find(
        (rule) => rule.command.split(" ").length === depth,
      );
      if (block) {
        lines.push(...windowsBlock(block));
        continue;
      }
      const prefixes = new Set(
        rules.map((rule) => rule.command.split(" ")[depth]),
      );
      for (const prefix of prefixes) {
        lines.push(`if /I "%~1"=="${prefix}" goto match${pending.length}`);
        pending.push({
          rules: rules.filter(
            (rule) => rule.command.split(" ")[depth] === prefix,
          ),
          depth: depth + 1,
        });
      }
      lines.push("goto pass");
    }
    lines.push(
      ":pass",
      'set "PATH=%PATH:*;=%"',
      `${exe} %*`,
      "exit /b %errorlevel%",
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

export async function applyCommandShims(
  env: NodeJS.ProcessEnv,
  entries = getBlockedCommands(),
): Promise<string | undefined> {
  if (!entries.length) return;
  const groups = new Map<string, BlockedCommand[]>();
  for (const entry of entries) {
    const exe = entry.command.split(" ")[0];
    if (!exe) continue;
    const group = groups.get(exe) ?? [];
    group.push(entry);
    groups.set(exe, group);
  }
  const win = process.platform === "win32";
  const files = [...groups].map(([exe, rules]) => ({
    name: win ? `${exe}.cmd` : exe,
    content: win ? windowsShim(exe, rules) : posixShim(exe, rules),
  }));
  const digest = createHash("sha256")
    .update(JSON.stringify(files))
    .digest("hex");
  const root = join(
    process.env[SANDBOX_SCRATCH_DIR_ENV] || resolveGlobalConfigDir(),
    "command-shims",
  );
  const dir = join(root, digest);
  const key =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const paths = (env[key] ?? process.env.PATH ?? "").split(delimiter);
  await Promise.all(
    files.map(({ name, content }) => ensureShim(dir, join(dir, name), content)),
  );
  env[key] = [dir, ...paths.filter((p) => dirname(p) !== root)].join(delimiter);
  return dir;
}
