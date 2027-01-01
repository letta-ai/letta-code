import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSubagentProcess } from "@/agent/subagents/subagent-process";
import { permissionMode } from "@/permissions/mode";
import { getRuntimeContext } from "@/runtime-context";
import { appendClaudePolicy } from "./external-command-policy";

export function claudePermissionMode():
  | "bypassPermissions"
  | "acceptEdits"
  | "dontAsk" {
  switch (getRuntimeContext()?.permissionMode ?? permissionMode.getMode()) {
    case "unrestricted":
      return "bypassPermissions";
    case "acceptEdits":
      return "acceptEdits";
    default:
      return "dontAsk";
  }
}

async function summariesDisabled(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 1_000_000) return true;
    const settings = JSON.parse(await readFile(path, "utf8"));
    return (
      settings?.showThinkingSummaries === false ||
      settings?.alwaysThinkingEnabled === false ||
      settings?.env?.MAX_THINKING_TOKENS === "0"
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export async function supportsThinkingSummaries(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  model = env.ANTHROPIC_MODEL,
): Promise<boolean> {
  if (
    env.MAX_THINKING_TOKENS === "0" ||
    (model &&
      !/^(?:default|opus(?:plan)?|sonnet|claude-(?:opus|sonnet)-4[.-](?:[6-9]|\d{2,}))(?:\[1m\])?$/i.test(
        model,
      ))
  )
    return false;
  const config =
    env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  if (
    (
      await Promise.all([
        summariesDisabled(join(config, "settings.json")),
        summariesDisabled(join(cwd, ".claude", "settings.json")),
        summariesDisabled(join(cwd, ".claude", "settings.local.json")),
      ])
    ).some(Boolean)
  )
    return false;
  try {
    const running = spawnSubagentProcess("claude", ["--version"], {
      cwd,
      env,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    let version = "";
    running.process.stdout.on("data", (chunk) => {
      version = (version + chunk).slice(0, 128);
    });
    running.process.stderr.resume();
    running.process.stdin.end();
    if ((await running.completion).exitCode !== 0) return false;
    const match = /^(\d+)\.(\d+)\.(\d+)\b/.exec(version.trim());
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return (
      major > 2 ||
      (major === 2 && (minor > 1 || (minor === 1 && Number(match[3]) >= 94)))
    );
  } catch {
    return false;
  }
}

export function thinkingDisabled(effort?: string) {
  return effort === "none" || effort === "off" || effort === "disabled";
}

export function buildClaudeStreamArgs(options: {
  model?: string;
  thinkingSummaries?: boolean;
  mode?: ReturnType<typeof claudePermissionMode>;
  reasoningEffort?: string;
  mcpReminder?: string;
  mcpServers?: Record<
    string,
    { command: string; args?: string[]; env?: Record<string, string> }
  >;
  resumeSessionId?: string;
  sessionId?: string;
  sessionName?: string;
  skillDirectories?: string[];
  resolvedExecutables?: ReadonlyMap<string, readonly string[]>;
}): string[] {
  const thinkingSummaries =
    options.thinkingSummaries && !thinkingDisabled(options.reasoningEffort);
  const args = [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--permission-mode",
    options.mode ?? claudePermissionMode(),
  ];
  if (thinkingSummaries) args.push("--thinking-display", "summarized");
  if (options.mcpServers && Object.keys(options.mcpServers).length)
    args.push(
      "--mcp-config",
      JSON.stringify({ mcpServers: options.mcpServers }),
    );
  if (options.model) args.push("--model", options.model);
  if (
    options.reasoningEffort !== undefined &&
    !thinkingDisabled(options.reasoningEffort)
  )
    args.push("--effort", options.reasoningEffort);
  if (options.resumeSessionId) args.push("--resume", options.resumeSessionId);
  else if (options.sessionId) args.push("--session-id", options.sessionId);
  if (options.sessionName && !options.resumeSessionId)
    args.push("--name", options.sessionName);
  appendClaudePolicy(args, options.mcpReminder, {
    resolvedExecutables: options.resolvedExecutables,
    thinkingSummaries,
  });
  if (options.skillDirectories?.length)
    args.push("--add-dir", ...options.skillDirectories);
  return args;
}
