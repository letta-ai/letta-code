import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ACTING_USER_ID_ENV } from "@/agent/acting-user";
import { getConversationId } from "@/agent/context";
import { buildParentMemoryNote } from "@/agent/parent-memory-note";
import type { SubagentConfig, SubagentResult } from "@/agent/subagents";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { getCurrentSubagentDepth } from "@/agent/subagents/subagent-depth";
import {
  spawnManagedWorkloadProcess,
  spawnSubagentProcess,
} from "@/agent/subagents/subagent-process";
import {
  getSessionAccessToken,
  peekSessionAccessToken,
} from "@/auth/org-credentials-session";
import { getServerUrl } from "@/backend/api/server-url";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { getMcpScopeAgentId, type ParentAgentLookup } from "@/mcp-scope";
import { applyCommandShims } from "@/permissions/command-shims";
import {
  buildMcpServersReminderText,
  listMcpServersForAgent,
  type McpServerReminderEntry,
  type McpServersReminderDependencies,
} from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserAttribution,
  getRuntimeContext,
} from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { reportExternalWorkerTurnFailure } from "@/telemetry/sandbox-failure-reporting";
import {
  captureSecretRedactions,
  scrubSecretsDeep,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import type { SubagentStartupErrorCode } from "@/types/subagent-protocol";
import { debugLog } from "@/utils/debug";
import type { ForwardedSkillFile } from "@/utils/forwarded-skill-files";
import { stageForwardedSkills } from "@/utils/forwarded-skill-files";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";
import { withNativeCliPath } from "@/utils/native-cli-env";
import type { SecretEntries } from "@/utils/secrets-store";
import { SUBAGENT_DEPTH_ENV } from "@/utils/subagent-depth-env";
import { SYSTEMD_MISSING_EXECUTABLE_PATTERN } from "@/utils/systemd-workload-scope";
import { runAntigravityTurn } from "./antigravity-session";
import { runClaudeTurn } from "./claude-stream-session";
import { waitForCloudRepositoryClones } from "./cloud-repository-wait";
import { CODEX_NOT_SIGNED_IN_ERROR, runCodexTurn } from "./codex-app-server";
import { CODEX_CONNECTION_ERROR } from "./codex-catalog-recovery";
import { runCursorTurn } from "./cursor-session";
import {
  appendClaudePolicy,
  resolveBlockedExecutableMap,
} from "./external-command-policy";
import { resolveExternalCodingAgentSkillRoots } from "./external-skill-workspaces";
import {
  type ExternalWorkerListeners,
  modelOutputListeners,
} from "./external-tool-call";
import {
  captureNativeSession,
  type NativeSessionCaptureReservation,
  rememberNativeSession,
  reportNativeSessionCaptureFailure,
  reserveNativeSessionCapture,
} from "./native-session-capture";
import { persistNativeSessionOwner } from "./native-session-owner";
import { runOpenCodeTurn } from "./opencode-session";

export const EXTERNAL_CODING_AGENT_TYPES = [
  "antigravity",
  "claude-code",
  "codex",
  "opencode",
  "cursor",
] as const;
export type ExternalCodingAgentType =
  (typeof EXTERNAL_CODING_AGENT_TYPES)[number];

export interface ExternalCodingAgentMcpOptions {
  inherit: boolean;
  servers?: string[];
}

export type ExternalCodingAgentMcpEntry = McpServerReminderEntry;

export interface ExternalCodingAgentRunOptions extends ExternalWorkerListeners {
  type: ExternalCodingAgentType;
  prompt: string;
  images?: Base64ImageContentPart[];
  imagePaths?: string[];
  description?: string;
  model?: string;
  reasoningEffort?: string;
  parentAgentId: string;
  parentConversationId?: string;
  taskId?: string;
  actingUserId?: string | null;
  resumeSessionId?: string;
  cwd?: string;
  cloudSkillRepositories?: string[];
  forwardedSkills?: ForwardedSkillFile[];
  mcpReminder?: string;
  signal?: AbortSignal;
  onStarted?: (agentId: string) => void;
  lifecycle?: SubagentLifecycle;
}

export interface ExternalCodingAgentCommand {
  executable: string;
  args: string[];
  stdin?: string;
}

export function createExternalCodingAgentConfig(
  type: ExternalCodingAgentType,
  fork = false,
): SubagentConfig {
  return {
    name: type,
    description: "External coding agent",
    systemPrompt: "",
    allowedTools: "all",
    recommendedModel: "inherit",
    skills: [],
    fork,
    launchProfile: "default",
    sandbox: "none",
  };
}

export interface ExternalCodingAgentProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface ExternalCodingAgentDependencies {
  waitForCloudRepositoryClones?: typeof waitForCloudRepositoryClones;
  runCodexTurn?: typeof runCodexTurn;
  runProcess?: (
    command: ExternalCodingAgentCommand,
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      signal?: AbortSignal;
    },
  ) => Promise<ExternalCodingAgentProcessResult>;
  runPreflight?: (
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ) => Promise<ExternalCodingAgentProcessResult>;
  env?: NodeJS.ProcessEnv;
  resolveSecretEnv?: (parentAgentId: string) => Promise<Record<string, string>>;
}

export function isExternalCodingAgentType(
  value: string,
): value is ExternalCodingAgentType {
  return (EXTERNAL_CODING_AGENT_TYPES as readonly string[]).includes(value);
}

const EXTERNAL_AGENT_ID_PREFIXES: Record<ExternalCodingAgentType, string> = {
  antigravity: "antigravity_",
  "claude-code": "claude_",
  codex: "codex_",
  opencode: "opencode_",
  cursor: "cursor_",
};
const NATIVE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatExternalCodingAgentId(
  type: ExternalCodingAgentType,
  sessionId: string,
  computer?: string,
): string {
  const id = `${EXTERNAL_AGENT_ID_PREFIXES[type]}${sessionId}`;
  return computer ? `${id}@${computer}` : id;
}

export function parseExternalCodingAgentId(agentId: string | undefined): {
  type: ExternalCodingAgentType;
  sessionId: string;
  computer?: string;
} | null {
  if (!agentId) return null;
  const separator = agentId.lastIndexOf("@");
  const nativeId = separator === -1 ? agentId : agentId.slice(0, separator);
  const computer = separator === -1 ? undefined : agentId.slice(separator + 1);
  if (computer !== undefined && !computer.trim()) return null;
  for (const type of EXTERNAL_CODING_AGENT_TYPES) {
    const prefix = EXTERNAL_AGENT_ID_PREFIXES[type];
    if (nativeId.startsWith(prefix)) {
      const sessionId = nativeId.slice(prefix.length);
      if (
        (type === "opencode"
          ? /^ses_[a-zA-Z0-9]+$/
          : NATIVE_SESSION_ID_PATTERN
        ).test(sessionId)
      ) {
        return { type, sessionId, ...(computer ? { computer } : {}) };
      }
    }
  }
  return null;
}

export function validateExternalCodingAgentMcpOptions(
  mcp: ExternalCodingAgentMcpOptions | undefined,
): string | null {
  if (!mcp) return null;
  if (typeof mcp.inherit !== "boolean") return "mcp.inherit must be a boolean";
  if (mcp.servers !== undefined) {
    if (
      !Array.isArray(mcp.servers) ||
      mcp.servers.some(
        (server) => typeof server !== "string" || server.trim().length === 0,
      )
    ) {
      return "mcp.servers must contain only non-empty server names";
    }
    if (!mcp.inherit) {
      return "mcp.servers requires mcp.inherit to be true";
    }
  }
  return null;
}

export function selectExternalCodingAgentMcpEntries(
  inventory: ExternalCodingAgentMcpEntry[],
  requestedServers?: string[],
): ExternalCodingAgentMcpEntry[] {
  const byName = new Map(inventory.map((entry) => [entry.name, entry]));
  if (!requestedServers) return [...byName.values()];
  const uniqueRequested = [...new Set(requestedServers)];
  const missing = uniqueRequested.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Requested MCP ${missing.length === 1 ? "server is" : "servers are"} not available to the parent agent: ${missing.join(", ")}`,
    );
  }
  return uniqueRequested.map(
    (name) => byName.get(name) as ExternalCodingAgentMcpEntry,
  );
}

export function buildExternalCodingAgentMcpReminder(
  entries: ExternalCodingAgentMcpEntry[],
): string {
  return buildMcpServersReminderText(entries);
}

export async function resolveExternalCodingAgentMcpReminder(
  parentAgentId: string,
  mcp: ExternalCodingAgentMcpOptions | undefined,
  deps: McpServersReminderDependencies & { signal?: AbortSignal } = {},
): Promise<string | undefined> {
  if (mcp?.inherit === false) return undefined;
  const { signal } = deps;
  signal?.throwIfAborted();
  const deadline = Promise.withResolvers<null>();
  const abort = () => deadline.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timeoutMs = 5_000;
  const timer = setTimeout(() => deadline.resolve(null), timeoutMs);
  let inventory: ExternalCodingAgentMcpEntry[];
  try {
    const scopeAgentId = await Promise.race([
      getMcpScopeAgentId(parentAgentId, undefined, deps.lookupParentAgent),
      deadline.promise,
    ]);
    if (scopeAgentId === null) return buildMcpServersReminderText(null);
    const result = await Promise.race([
      listMcpServersForAgent(
        scopeAgentId,
        createSharedReminderState(),
        deps,
        timeoutMs,
      ).catch((error) => {
        debugLog("mcp", "Failed to load worker MCP inventory: %s", error);
        return null;
      }),
      deadline.promise,
    ]);
    if (!result) return buildMcpServersReminderText(null);
    inventory = result.entries;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  return buildExternalCodingAgentMcpReminder(
    selectExternalCodingAgentMcpEntries(inventory, mcp?.servers),
  );
}

export function buildExternalCodingAgentCommand(
  options: Pick<
    ExternalCodingAgentRunOptions,
    | "type"
    | "prompt"
    | "model"
    | "reasoningEffort"
    | "resumeSessionId"
    | "cwd"
    | "mcpReminder"
  > & {
    resolvedExecutables?: ReadonlyMap<string, readonly string[]>;
  },
): ExternalCodingAgentCommand {
  if (options.type === "opencode") {
    return {
      executable: "opencode",
      args: ["serve", "--hostname=127.0.0.1", "--port=0"],
    };
  }
  if (options.type === "claude-code") {
    const args = [
      "--print",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "acceptEdits",
      "--allowed-tools",
      "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch",
    ];
    if (options.model) args.push("--model", options.model);
    if (options.reasoningEffort !== undefined)
      args.push("--effort", options.reasoningEffort);
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }
    appendClaudePolicy(args, options.mcpReminder, {
      resolvedExecutables: options.resolvedExecutables,
    });
    return { executable: "claude", args, stdin: options.prompt };
  }

  return { executable: "codex", args: ["app-server"] };
}

function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runProcess(
  command: ExternalCodingAgentCommand,
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ExternalCodingAgentProcessResult> {
  const running = await spawnManagedWorkloadProcess(
    command.executable,
    command.args,
    options,
  );
  let stdout = "";
  let stderr = "";
  running.process.stdout.setEncoding("utf8");
  running.process.stderr.setEncoding("utf8");
  running.process.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  running.process.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  running.process.stdin.end(command.stdin);
  const result = await running.completion;
  return { exitCode: result.exitCode, stdout, stderr };
}

const MISSING_EXECUTABLE_PREFIX = "Required executable '";
const CODEX_NOT_READY_PREFIX = "Codex executable is not ready";
const CLAUDE_NOT_SIGNED_IN_PREFIX = "claude-code authentication is not ready";

async function defaultRunPreflight(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExternalCodingAgentProcessResult> {
  signal?.throwIfAborted();
  const running = spawnSubagentProcess(executable, args, {
    cwd: getCurrentWorkingDirectory(),
    env,
    signal,
  });
  const child = running.process;
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const errorPromise = once(child, "error").then(([error]) => {
    throw error;
  });
  const closePromise = running.completion.then(({ exitCode }) => exitCode);
  try {
    const exitCode = await Promise.race([closePromise, errorPromise]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(
        `${MISSING_EXECUTABLE_PREFIX}${executable}' was not found on PATH`,
      );
    }
    throw error;
  }
}

export function classifyExternalCodingAgentStartupError(
  error: string,
): SubagentStartupErrorCode | undefined {
  if (
    error.startsWith(MISSING_EXECUTABLE_PREFIX) ||
    error.startsWith(CODEX_NOT_READY_PREFIX) ||
    SYSTEMD_MISSING_EXECUTABLE_PATTERN.test(error)
  )
    return "not_installed";
  if (
    error.startsWith(CLAUDE_NOT_SIGNED_IN_PREFIX) ||
    error.startsWith(CODEX_NOT_SIGNED_IN_ERROR) ||
    error.startsWith(CODEX_CONNECTION_ERROR) ||
    error.startsWith("Cursor is not signed in:") ||
    error.startsWith("Antigravity is not signed in:")
  )
    return "not_signed_in";
  return undefined;
}

function preflightArgs(type: ExternalCodingAgentType): string[] {
  return type === "claude-code" ? ["auth", "status", "--json"] : ["--version"];
}

function assertPreflightReady(
  type: ExternalCodingAgentType,
  result: ExternalCodingAgentProcessResult,
): void {
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (type === "claude-code") {
    try {
      const parsed = JSON.parse(result.stdout) as { loggedIn?: unknown };
      if (result.exitCode === 0 && parsed.loggedIn === true) return;
    } catch {}
  } else if (result.exitCode === 0) {
    return;
  }
  throw new Error(
    type === "codex"
      ? `${CODEX_NOT_READY_PREFIX}${output ? `: ${output}` : ""}`
      : `${CLAUDE_NOT_SIGNED_IN_PREFIX}${output ? `: ${output}` : ""}`,
  );
}

export function parseExternalCodingAgentOutput(
  type: ExternalCodingAgentType,
  stdout: string,
): { report: string; sessionId?: string } {
  if (type === "claude-code") {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    if (value.is_error === true) {
      throw new Error(
        typeof value.result === "string" ? value.result : "Claude Code failed",
      );
    }
    return {
      report: typeof value.result === "string" ? value.result : stdout.trim(),
      ...(typeof value.session_id === "string"
        ? { sessionId: value.session_id }
        : {}),
    };
  }

  let report = "";
  let sessionId: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const value = JSON.parse(line) as Record<string, unknown>;
    if (
      value.type === "thread.started" &&
      typeof value.thread_id === "string"
    ) {
      sessionId = value.thread_id;
    }
    if (value.type === "item.completed") {
      const item = value.item;
      if (
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "agent_message" &&
        typeof (item as Record<string, unknown>).text === "string"
      ) {
        report = (item as Record<string, unknown>).text as string;
      }
    }
  }
  return {
    report: report || stdout.trim(),
    ...(sessionId ? { sessionId } : {}),
  };
}

export async function resolveExternalCodingAgentSecretEnv(
  parentAgentId: string,
  lookupParent?: ParentAgentLookup,
): Promise<Record<string, string>> {
  return (await resolveExternalWorkerSecrets(parentAgentId, lookupParent)).env;
}

export async function resolveExternalWorkerSecrets(
  parentAgentId: string,
  lookupParent?: ParentAgentLookup,
) {
  const { ensureSecretsLoaded, loadSecretEntries, secretEnvironment } =
    await import("@/utils/secrets-store");
  let inherited: SecretEntries = {};
  try {
    const scopeAgentId = await getMcpScopeAgentId(
      parentAgentId,
      undefined,
      lookupParent,
    );
    if (scopeAgentId !== parentAgentId) {
      await ensureSecretsLoaded(scopeAgentId);
      inherited = loadSecretEntries(scopeAgentId);
    }
  } catch {}
  try {
    await ensureSecretsLoaded(parentAgentId);
  } catch {}
  return secretEnvironment({
    ...inherited,
    ...loadSecretEntries(parentAgentId),
  });
}

const EXTERNAL_WORKER_SECRETS_REMINDER = `${SYSTEM_REMINDER_OPEN}
Secrets are injected into this process's environment, so dumping environment variables or process command lines (\`env\`, \`printenv\`, \`ps\` args) exposes credentials in tool output and can trigger automatic key revocation. Instead, test whether a single named variable is set without printing its value (for example, \`[ -n "\${VAR_NAME:-}" ]\`), and read non-secret IDs directly by exact name (\`$AGENT_ID\`, \`$LETTA_PARENT_CONVERSATION_ID\`).
${SYSTEM_REMINDER_CLOSE}`;

export interface ExternalWorkerLaunchEnv {
  env: NodeJS.ProcessEnv;
  secretEnv: Record<string, string>;
  mcpReminder?: string;
}

export async function buildExternalWorkerLaunchEnv(
  options: Pick<
    ExternalCodingAgentRunOptions,
    "parentAgentId" | "parentConversationId" | "actingUserId" | "mcpReminder"
  >,
  deps: Pick<ExternalCodingAgentDependencies, "env" | "resolveSecretEnv"> = {},
): Promise<ExternalWorkerLaunchEnv> {
  let injected: Pick<ExternalWorkerLaunchEnv, "env" | "secretEnv">;
  if (deps.resolveSecretEnv) {
    const values = await deps.resolveSecretEnv(options.parentAgentId);
    injected = { env: values, secretEnv: values };
  } else {
    injected = await resolveExternalWorkerSecrets(options.parentAgentId);
  }
  const secretEnv = { ...injected.secretEnv };
  const baseEnv = deps.env ?? process.env;
  const env = withNativeCliPath({
    ...baseEnv,
    ...injected.env,
    AGENT_ID: options.parentAgentId,
    LETTA_AGENT_ID: options.parentAgentId,
    LETTA_PARENT_AGENT_ID: options.parentAgentId,
    LETTA_PARENT_CONVERSATION_ID:
      options.parentConversationId ?? getConversationId() ?? "default",
    LETTA_CODE_AGENT_ROLE: "subagent",
    [SUBAGENT_DEPTH_ENV]: String(getCurrentSubagentDepth() + 1),
  });
  const sessionAccessToken = await getSessionAccessToken().catch(() =>
    peekSessionAccessToken(),
  );
  let apiKey = sessionAccessToken || baseEnv.LETTA_API_KEY;
  try {
    if (!apiKey && deps.env === undefined) {
      apiKey = settingsManager.getSettings().env?.LETTA_API_KEY;
    }
    if (!env.LETTA_BASE_URL && (deps.env === undefined || apiKey)) {
      env.LETTA_BASE_URL = getServerUrl();
    }
  } catch {}
  if (apiKey) env.LETTA_API_KEY = apiKey;
  if (env.LETTA_API_KEY) secretEnv.LETTA_API_KEY = env.LETTA_API_KEY;
  if (typeof options.actingUserId === "string") {
    env[ACTING_USER_ID_ENV] = options.actingUserId;
  } else if (
    options.actingUserId === null ||
    getRuntimeContext()?.suppressActingUserFallback
  ) {
    delete env[ACTING_USER_ID_ENV];
  }
  await applyCommandShims(env);
  const parentMemoryNote = buildParentMemoryNote(options.parentAgentId);
  const mcpReminder =
    [
      parentMemoryNote
        ? `${SYSTEM_REMINDER_OPEN}\n${parentMemoryNote}\n${SYSTEM_REMINDER_CLOSE}`
        : undefined,
      Object.keys(secretEnv).length > 0
        ? EXTERNAL_WORKER_SECRETS_REMINDER
        : undefined,
      options.mcpReminder,
    ]
      .filter(Boolean)
      .join("\n\n") || undefined;
  return { env, secretEnv, mcpReminder };
}

export interface ExternalWorkerResumeEnvDependencies
  extends Pick<ExternalCodingAgentDependencies, "env" | "resolveSecretEnv"> {
  resolveMcpReminder?: (parentAgentId: string) => Promise<string | undefined>;
}

export async function buildExternalWorkerResumeEnv(
  options: Pick<
    ExternalCodingAgentRunOptions,
    "parentAgentId" | "actingUserId" | "signal"
  >,
  deps: ExternalWorkerResumeEnvDependencies = {},
): Promise<ExternalWorkerLaunchEnv> {
  const mcpReminder = await (
    deps.resolveMcpReminder ??
    ((parentAgentId: string) =>
      resolveExternalCodingAgentMcpReminder(parentAgentId, undefined, {
        signal: options.signal,
      }))
  )(options.parentAgentId).catch(() => undefined);
  options.signal?.throwIfAborted();
  return buildExternalWorkerLaunchEnv({ ...options, mcpReminder }, deps);
}

export function scrubExternalWorkerResult(
  result: SubagentResult,
  secretEnv: Record<string, string>,
): SubagentResult {
  return {
    ...result,
    report: scrubSecretsFromString(result.report, secretEnv),
    ...(result.error !== undefined && {
      error: scrubSecretsFromString(result.error, secretEnv),
    }),
  };
}

export function scrubWorkerListeners(
  listeners: ExternalWorkerListeners,
  secretEnv: Record<string, string>,
): ExternalWorkerListeners {
  const { onModelOutput, onToolCall, onText, onToolResult, onReasoning } =
    listeners;
  if (Object.keys(secretEnv).length === 0)
    return { onModelOutput, onToolCall, onText, onToolResult, onReasoning };
  const redactions = captureSecretRedactions(undefined, secretEnv);
  const scrub = <T>(value: T) => scrubSecretsDeep(value, redactions);
  return {
    onModelOutput,
    onToolCall: onToolCall && ((call) => onToolCall(scrub(call))),
    onText: onText && ((text, phase) => onText(scrub(text), phase)),
    onToolResult: onToolResult && ((result) => onToolResult(scrub(result))),
    onReasoning: onReasoning && ((text) => onReasoning(scrub(text))),
  };
}

export async function runExternalCodingAgent(
  options: ExternalCodingAgentRunOptions,
  deps: ExternalCodingAgentDependencies = {},
): Promise<SubagentResult> {
  const startedAt = Date.now();
  const { env, secretEnv, mcpReminder } = await buildExternalWorkerLaunchEnv(
    options,
    deps,
  );
  if (options.type === "antigravity" && env.GEMINI_API_KEY)
    secretEnv.GEMINI_API_KEY = env.GEMINI_API_KEY;
  if (options.type === "claude-code" && options.reasoningEffort !== undefined)
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
  await using forwardedSkills = await stageForwardedSkills(
    options.forwardedSkills,
  );
  const forwardedSkillsId = forwardedSkills?.id;
  const onStarted = options.onStarted;
  options = {
    ...options,
    ...(forwardedSkills && {
      onStarted: (agentId: string) => {
        if (
          options.parentConversationId ||
          options.type === "cursor" ||
          options.type === "antigravity"
        )
          forwardedSkills.retain();
        onStarted?.(agentId);
      },
    }),
    ...scrubWorkerListeners(options, secretEnv),
    mcpReminder,
  };
  const cwd = options.cwd ?? getCurrentWorkingDirectory();
  const captureActingUserId =
    options.actingUserId !== undefined
      ? options.actingUserId
      : getRuntimeActingUserAttribution();
  const scope = options.parentConversationId
    ? {
        agentId: options.parentAgentId,
        conversationId: options.parentConversationId,
        actingUserId: captureActingUserId,
        cloudSkillRepositories: options.cloudSkillRepositories,
        forwardedSkillsId,
        cwd,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        ...(options.description ? { description: options.description } : {}),
      }
    : undefined;
  const traceContext = scope
    ? {
        actingUserId: scope.actingUserId,
        secretValues: Object.values(secretEnv),
        parent_agent_id: scope.agentId,
        parent_conversation_id: scope.conversationId,
        task_id: options.taskId ?? randomUUID(),
        task_description: options.description,
      }
    : undefined;
  try {
    options.signal?.throwIfAborted();
    if (options.cloudSkillRepositories?.length) {
      const waitForClones =
        deps.waitForCloudRepositoryClones ?? waitForCloudRepositoryClones;
      await waitForClones(options.cloudSkillRepositories, {
        signal: options.signal,
      });
      options.signal?.throwIfAborted();
    }
  } catch (error) {
    return {
      agentId: options.parentAgentId,
      model: options.model,
      report: "",
      success: false,
      error: scrubSecretsFromString(normalizeError(error), secretEnv),
      durationMs: Date.now() - startedAt,
    };
  }
  if (options.type === "antigravity")
    return await runAntigravityTurn(
      { ...options, cwd, traceContext, forwardedSkillsId },
      env,
      secretEnv,
    );
  const source = options.type === "claude-code" ? "claude_code" : "codex";
  let captureReservation: Promise<NativeSessionCaptureReservation> | undefined;
  let captureSessionId = options.resumeSessionId;
  const reserveCapture = (sessionId: string) => {
    captureSessionId = sessionId;
    captureReservation ??= reserveNativeSessionCapture(
      source,
      sessionId,
      scope as NonNullable<typeof scope>,
      env,
    );
    return captureReservation;
  };
  const capture = async (
    rawResult: SubagentResult,
  ): Promise<SubagentResult> => {
    const result = scrubExternalWorkerResult(rawResult, secretEnv);
    if (!result.success && !options.signal?.aborted) {
      reportExternalWorkerTurnFailure({
        harness: options.type,
        error: result.error ?? "",
        errorCode: result.errorCode,
        agentId: options.parentAgentId,
        conversationId: options.parentConversationId,
        taskId: options.taskId,
      });
    }
    const sessionId = result.runtimeSessionId ?? captureSessionId;
    if (scope && sessionId) {
      try {
        const reservation = captureReservation
          ? await captureReservation
          : undefined;
        if (reservation) {
          await reservation.capture();
        } else {
          await captureNativeSession(source, sessionId, scope, env);
        }
      } catch (error) {
        reportNativeSessionCaptureFailure(source, sessionId, error);
      }
    }
    return result;
  };
  const skillRoots = resolveExternalCodingAgentSkillRoots(
    cwd,
    options.cloudSkillRepositories,
    deps.env ?? process.env,
    options.type,
    forwardedSkillsId,
  );
  if (options.type === "opencode") {
    const result = await runOpenCodeTurn(
      {
        ...options,
        cwd,
        sessionName: options.description,
        skillRoots,
        onStarted: (sessionId) => {
          if (scope) persistNativeSessionOwner("opencode", sessionId, scope);
          options.onStarted?.(
            formatExternalCodingAgentId("opencode", sessionId),
          );
        },
      },
      env,
    );
    return scrubExternalWorkerResult(result, secretEnv);
  }
  if (options.type === "cursor") {
    return await runCursorTurn(
      {
        ...options,
        cwd,
        forwardedSkillsId,
        sessionName: options.description,
        onStarted: (sessionId) =>
          options.onStarted?.(formatExternalCodingAgentId("cursor", sessionId)),
      },
      env,
      secretEnv,
    );
  }
  if (options.type === "codex") {
    try {
      const preflight = await (deps.runPreflight ?? defaultRunPreflight)(
        "codex",
        preflightArgs("codex"),
        env,
        options.signal,
      );
      options.signal?.throwIfAborted();
      assertPreflightReady("codex", preflight);
      if (scope && options.resumeSessionId) {
        await reserveCapture(options.resumeSessionId);
      }
      const result = await (deps.runCodexTurn ?? runCodexTurn)(
        {
          traceContext,
          prompt: options.prompt,
          imagePaths: options.imagePaths,
          parentAgentId: options.parentAgentId,
          cwd,
          skillRoots,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
          mcpReminder: options.mcpReminder,
          signal: options.signal,
          resumeThreadId: options.resumeSessionId,
          threadName: options.description,
          lifecycle: options.lifecycle,
          scrubText: (text) => scrubSecretsFromString(text, secretEnv),
          ...modelOutputListeners(options, () =>
            options.lifecycle?.handle({ type: "model_output" }),
          ),
          beforeStart: async (threadId) => {
            if (scope && !captureReservation) {
              if (!options.resumeSessionId) {
                rememberNativeSession("codex", threadId, scope);
              }
              await reserveCapture(threadId);
            }
          },
          onStarted: (nativeThreadId) =>
            options.onStarted?.(
              formatExternalCodingAgentId("codex", nativeThreadId),
            ),
        },
        { env },
      );
      return capture(result);
    } catch (error) {
      return capture({
        agentId: options.parentAgentId,
        model: options.model,
        report: "",
        success: false,
        error: normalizeError(error),
        durationMs: Date.now() - startedAt,
      });
    }
  }
  try {
    const preflight = await (deps.runPreflight ?? defaultRunPreflight)(
      options.type === "claude-code" ? "claude" : "codex",
      preflightArgs(options.type),
      env,
      options.signal,
    );
    options.signal?.throwIfAborted();
    assertPreflightReady(options.type, preflight);
    if (options.type === "claude-code" && !deps.runProcess) {
      const sessionId = options.resumeSessionId ?? randomUUID();
      if (scope && !options.resumeSessionId)
        rememberNativeSession("claude_code", sessionId, scope);
      if (scope) await reserveCapture(sessionId);
      options.signal?.throwIfAborted();
      options.onStarted?.(
        formatExternalCodingAgentId("claude-code", sessionId),
      );
      return capture(
        await runClaudeTurn(
          {
            traceContext,
            prompt: options.prompt,
            images: options.images,
            parentAgentId: options.parentAgentId,
            cwd,
            skillRoots,
            model: options.model,
            reasoningEffort: options.reasoningEffort,
            mcpReminder: options.mcpReminder,
            signal: options.signal,
            resumeSessionId: options.resumeSessionId,
            sessionId,
            sessionName: options.description,
            onToolCall: options.onToolCall,
            onText: options.onText,
            onToolResult: options.onToolResult,
            onReasoning: options.onReasoning,
            lifecycle: options.lifecycle,
            scrubText: (text) => scrubSecretsFromString(text, secretEnv),
          },
          { env },
        ),
      );
    }
    const resolvedExecutables =
      options.type === "claude-code"
        ? await resolveBlockedExecutableMap(env, cwd)
        : undefined;
    const result = await (deps.runProcess ?? runProcess)(
      buildExternalCodingAgentCommand({ ...options, cwd, resolvedExecutables }),
      { cwd, env, signal: options.signal },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `${options.type} exited with code ${result.exitCode ?? "unknown"}: ${(result.stderr || result.stdout).trim()}`,
      );
    }
    const parsed = parseExternalCodingAgentOutput(options.type, result.stdout);
    if (!parsed.sessionId) {
      throw new Error(
        `${options.type} completed without a resumable session ID`,
      );
    }
    if (scope && !options.resumeSessionId)
      rememberNativeSession(source, parsed.sessionId, scope);
    return capture({
      agentId: formatExternalCodingAgentId(options.type, parsed.sessionId),
      runtimeSessionId: parsed.sessionId,
      model: options.model,
      report: parsed.report,
      success: true,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const message = normalizeError(error);
    return capture({
      agentId: options.parentAgentId,
      model: options.model,
      report: "",
      success: false,
      error: message,
      durationMs: Date.now() - startedAt,
    });
  }
}
