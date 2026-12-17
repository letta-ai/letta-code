import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SANDBOX_SCRATCH_DIR_ENV } from "@/sandbox/spec";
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

let active:
  | { dir: string; entries: BlockedCommand[]; present: boolean }
  | undefined;
let writes = Promise.resolve();

export function getCommandPolicyPath(
  dir: string = resolveGlobalConfigDir(),
): string {
  return join(dir, "policy", "command-policy.json");
}

export function getLegacyCommandPolicyPath(
  dir: string = resolveGlobalConfigDir(),
): string {
  return join(dir, "command-policy.json");
}

function effectivePolicyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env === process.env ? env : { ...process.env, ...env };
}

export function getCommandPolicyConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveGlobalConfigDir(effectivePolicyEnv(env));
}

export function getCommandPolicyDirectoryRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const effectiveEnv = effectivePolicyEnv(env);
  const dir = resolveGlobalConfigDir(effectiveEnv);
  const roots = [
    join(dir, "policy"),
    join(dir, "command-shims"),
    join(dir, "codex-policy-home"),
  ];
  const scratch = effectiveEnv[SANDBOX_SCRATCH_DIR_ENV]?.trim();
  if (scratch) roots.push(join(scratch, "command-shims"));
  return roots;
}

export function getCommandPolicyReadonlyRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dir = getCommandPolicyConfigDir(env);
  return [
    ...getCommandPolicyDirectoryRoots(env),
    getLegacyCommandPolicyPath(dir),
  ];
}

function readPolicyFile(file: string): BlockedCommand[] | undefined {
  try {
    const entries = parseBlockedCommands(JSON.parse(readFileSync(file)));
    if (!entries) throw new Error("Invalid organization command policy");
    return entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function loadCommandPolicy(dir: string): {
  entries: BlockedCommand[];
  present: boolean;
} {
  const current = readPolicyFile(getCommandPolicyPath(dir));
  if (current) return { entries: current, present: true };
  const legacy = readPolicyFile(getLegacyCommandPolicyPath(dir));
  if (legacy) return { entries: legacy, present: true };
  return { entries: [], present: false };
}

export function getBlockedCommands(): readonly BlockedCommand[] {
  const dir = resolveGlobalConfigDir();
  if (active?.dir === dir) return active.entries;
  const loaded = loadCommandPolicy(dir);
  active = { dir, ...loaded };
  return loaded.entries;
}

export function isCommandPolicyProtectionActive(): boolean {
  const dir = resolveGlobalConfigDir();
  if (active?.dir !== dir) getBlockedCommands();
  return Boolean(active?.present || active?.entries.length);
}

export async function updateCommandPolicy(
  value: BlockedCommand[],
): Promise<void> {
  const dir = resolveGlobalConfigDir();
  const entries = parseBlockedCommands(value);
  if (!entries) throw new Error("Invalid organization command policy");
  active = { dir, entries, present: true };
  const file = getCommandPolicyPath(dir);
  writes = writes
    .catch(() => {})
    .then(async () => {
      await mkdir(join(dir, "policy"), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}`;
      try {
        await writeFile(temp, JSON.stringify(entries), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temp, file);
        await rm(getLegacyCommandPolicyPath(dir), { force: true });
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
