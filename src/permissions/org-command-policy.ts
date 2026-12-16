import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFileSync } from "@/utils/fs";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";
import {
  executableName,
  extractShellDenyCandidates,
  innerScript,
  normalizeExecutableToken,
  tokenizeShell,
  unwrapCommandWords,
} from "./shell-command-normalization";

export interface BlockedCommand {
  command: string;
  description: string | null;
}

export function parseBlockedCommands(value: unknown): BlockedCommand[] | null {
  if (!Array.isArray(value)) return null;
  const entries = new Map<string, BlockedCommand>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.command !== "string" ||
      !(item.description === null || typeof item.description === "string")
    )
      return null;
    const command = item.command.trim().replace(/\s+/g, " ").toLowerCase();
    if (!/^[a-z0-9_][a-z0-9_.+-]*(?: [a-z0-9_.+@=-]+)*$/.test(command))
      return null;
    entries.set(command, { command, description: item.description });
  }
  return [...entries.values()];
}

let active: { dir: string; entries: BlockedCommand[] } | undefined;
let writes = Promise.resolve();

export function getBlockedCommands(): readonly BlockedCommand[] {
  const dir = resolveGlobalConfigDir();
  if (active?.dir === dir) return active.entries;
  let entries: BlockedCommand[] | null = [];
  try {
    entries = parseBlockedCommands(
      JSON.parse(readFileSync(join(dir, "command-policy.json"))),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!entries) throw new Error("Invalid organization command policy");
  active = { dir, entries };
  return entries;
}

export async function updateCommandPolicy(
  value: BlockedCommand[],
): Promise<void> {
  const dir = resolveGlobalConfigDir();
  const entries = parseBlockedCommands(value);
  if (!entries) throw new Error("Invalid organization command policy");
  active = { dir, entries };
  const file = join(dir, "command-policy.json");
  writes = writes
    .catch(() => {})
    .then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}`;
      try {
        await writeFile(temp, JSON.stringify(entries), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    });
  await writes;
}

export const globalOptionsWithValue = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--context",
  "--cluster",
  "--kubeconfig",
  "-n",
  "-s",
  "--server",
  "--user",
  "--as",
  "--as-group",
  "--profile",
  "--project",
  "--region",
  "--account",
  "--configuration",
];

function matchPrefix(
  argv: string[],
  entries: readonly BlockedCommand[],
): BlockedCommand | undefined {
  if (!entries.length || !argv.length) return;
  const name = normalizeExecutableToken(argv[0] ?? "");
  const plain = name.replace(/\.(exe|com|cmd|bat)$/, "");
  let index = 1;
  while (argv[index]?.startsWith("-")) {
    const flag = argv[index++] ?? "";
    if (flag === "--") break;
    if (globalOptionsWithValue.includes(flag)) index++;
  }
  for (const entry of entries) {
    const [exe, ...prefix] = entry.command.split(" ");
    if (
      (exe === name || exe === plain) &&
      prefix.every((word, i) => word === argv[index + i]?.toLowerCase())
    )
      return entry;
  }
  return undefined;
}

function matchCommands(
  input: string | string[],
  entries: readonly BlockedCommand[],
): BlockedCommand | undefined {
  if (!entries.length) return;
  const pending = new Set([input]);
  for (const script of pending) {
    const candidates =
      typeof script === "string"
        ? extractShellDenyCandidates(script)
        : [script];
    for (const candidate of candidates) {
      const words =
        typeof candidate === "string"
          ? tokenizeShell(candidate, true)
          : candidate;
      const command = unwrapCommandWords(words);
      const match =
        matchPrefix(words, entries) ??
        (command.length !== words.length && matchPrefix(command, entries));
      if (match) return match;
      const [name, ...args] = command;
      const nested = name && innerScript(executableName(name), args);
      if (
        nested &&
        (typeof script !== "string" || nested.length < script.length)
      )
        pending.add(nested);
    }
  }
  return undefined;
}

export function matchBlockedArgv(
  argv: string[],
  entries: readonly BlockedCommand[],
): BlockedCommand | undefined {
  return matchCommands(argv, entries);
}

export function matchBlockedCommand(
  raw: string,
  entries: readonly BlockedCommand[],
): BlockedCommand | undefined {
  return matchCommands(raw, entries);
}

export function matchCommandInput(
  input: unknown,
  entries = getBlockedCommands(),
): BlockedCommand | undefined {
  if (typeof input === "string") return matchBlockedCommand(input, entries);
  if (Array.isArray(input) && input.every((word) => typeof word === "string"))
    return matchBlockedArgv(input, entries);
  return undefined;
}

export function formatBlockedCommandMessage(entry: BlockedCommand): string {
  return `Blocked by organization command policy: "${entry.command}"${entry.description ? ` (${entry.description})` : ""}`;
}
