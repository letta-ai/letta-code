import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ModelListItem } from "@cursor/sdk";
import { ACTING_USER_ID_ENV } from "@/agent/acting-user";
import type { SubagentResult } from "@/agent/subagents";
import { getCurrentSubagentDepth } from "@/agent/subagents/subagent-depth";
import { spawnManagedWorkloadProcess } from "@/agent/subagents/subagent-process";
import { withMcpTimeout } from "@/backend/api/unified-mcp";
import { permissionMode } from "@/permissions/mode";
import { isCommandPolicyProtectionActive } from "@/permissions/org-command-policy";
import { isFilePolicyProtectionActive } from "@/permissions/org-file-policy";
import {
  getRuntimeActingUserAttribution,
  getRuntimeContext,
} from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { forwardedSkillsRoot } from "@/utils/forwarded-skill-files";
import { electronRunAsNodeEnv } from "@/utils/letta-cli-launcher";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { SUBAGENT_DEPTH_ENV } from "@/utils/subagent-depth-env";
import { discoverMcpServers, nativeMcpServers } from "./cloud-tools-config";
import { createCursorProgress } from "./cursor-progress";
import type { CursorWorkerEvent, CursorWorkerStart } from "./cursor-worker";
import { withCommandPolicyNotice } from "./external-command-policy";
import type { ExternalWorkerListeners } from "./external-tool-call";
import { withExternalWorkerSessionId } from "./external-worker-session-prompt";

import {
  persistNativeSessionOwner,
  readNativeSessionOwner,
} from "./native-session-owner";

interface CursorTurnOptions extends ExternalWorkerListeners {
  prompt: string;
  parentAgentId: string;
  parentConversationId?: string;
  actingUserId?: string | null;
  cwd: string;
  cloudSkillRepositories?: string[];
  forwardedSkillsId?: string;
  model?: string;
  reasoningEffort?: string;
  mcpReminder?: string;
  signal?: AbortSignal;
  resumeSessionId?: string;
  sessionName?: string;
  onStarted?: (sessionId: string) => void;
}

interface ActiveTurn {
  completion: Promise<SubagentResult>;
  steer: (prompt: string) => Promise<boolean>;
  interrupt: () => Promise<void>;
}

const sessions = new Map<string, ActiveTurn>();
const queued = new Map<
  string,
  { completion: Promise<SubagentResult>; started: boolean }
>();
let shutdown = new AbortController();
const locks = new Map<string, Promise<unknown>>();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PARENT_AGENT_ID = /^[\w-]+$/;

function key(
  options: Pick<CursorTurnOptions, "parentAgentId">,
  id: string,
): string {
  if (!UUID.test(id) || !PARENT_AGENT_ID.test(options.parentAgentId))
    throw new Error("Invalid Cursor session or parent ID");
  return `${options.parentAgentId}/${id}`;
}

export function ownsCursorSession(parentAgentId: string, id: string): boolean {
  if (!UUID.test(id) || !PARENT_AGENT_ID.test(parentAgentId)) return false;
  const sessionKey = key({ parentAgentId }, id);
  const owner = readNativeSessionOwner("cursor", id);
  return owner
    ? owner.agentId === parentAgentId
    : existsSync(
        join(
          resolveGlobalConfigDir(),
          "cursor-sessions",
          sessionKey,
          "config.json",
        ),
      );
}

export function resolveCursorWorkerPath(): string {
  const source = fileURLToPath(new URL("./cursor-worker.ts", import.meta.url));
  if (existsSync(source)) return source;
  const bundled = fileURLToPath(new URL("./cursor-worker.js", import.meta.url));
  if (!existsSync(bundled))
    throw new Error("Cursor worker is missing; reinstall Letta Code.");
  return bundled;
}

export async function runCursorTurn(
  options: CursorTurnOptions,
  env: NodeJS.ProcessEnv = process.env,
  secrets: Record<string, string> = {},
): Promise<SubagentResult> {
  const id = options.resumeSessionId ?? randomUUID();
  const startedAt = Date.now();
  const sensitive = {
    ...secrets,
    ...(env.CURSOR_API_KEY ? { CURSOR_API_KEY: env.CURSOR_API_KEY } : {}),
  };
  const redact = (text: string) => scrubSecretsFromString(text, sensitive);
  const base = {
    agentId: `cursor_${id}`,
    runtimeSessionId: id,
    model: options.model,
  };
  const lifetime = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([lifetime.signal, options.signal])
    : lifetime.signal;
  let steer: ActiveTurn["steer"] = async () => false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: string | undefined;
  const watch = (ms: number, message: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timeout = message;
      lifetime.abort();
    }, ms);
  };
  const failure = (error: unknown): SubagentResult => ({
    ...base,
    success: false,
    report: "",
    error: redact(error instanceof Error ? error.message : String(error)),
    durationMs: Date.now() - startedAt,
  });
  try {
    options.signal?.throwIfAborted();
    const sessionKey = key(options, id);
    if (sessions.has(sessionKey))
      throw new Error("Cursor session already has an active turn");
    if (!env.CURSOR_API_KEY)
      throw new Error(
        "Cursor is not signed in: add CURSOR_API_KEY to the agent's secrets or the selected computer's environment.",
      );
    if (!options.resumeSessionId && !options.model)
      throw new Error(
        "Cursor requires an explicit model on the first Agent call; pick an ID from `letta model list --worker cursor`.",
      );
    if (
      options.resumeSessionId &&
      !ownsCursorSession(options.parentAgentId, id)
    )
      throw new Error("Cursor session does not belong to this agent");
    persistNativeSessionOwner("cursor", id, {
      agentId: options.parentAgentId,
      conversationId: options.parentConversationId ?? "default",
      cwd: options.cwd,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      cloudSkillRepositories: options.cloudSkillRepositories,
      forwardedSkillsId: options.forwardedSkillsId,
    });
    const owner = readNativeSessionOwner("cursor", id);
    if (owner?.agentId !== options.parentAgentId)
      throw new Error("Cursor session does not belong to this agent");
    const stateDir = join(
      resolveGlobalConfigDir(),
      "cursor-sessions",
      sessionKey,
    );
    const completion = execute(stateDir, owner.forwardedSkillsId)
      .catch(failure)
      .finally(() => {
        clearTimeout(timer);
        sessions.delete(sessionKey);
      });
    sessions.set(sessionKey, {
      completion,
      steer: (prompt) => steer(prompt),
      interrupt: async () => {
        lifetime.abort();
        await completion;
      },
    });
    return completion;
  } catch (error) {
    return failure(error);
  }

  async function execute(
    stateDir: string,
    forwardedSkillsId?: string,
  ): Promise<SubagentResult> {
    const stored:
      | Pick<
          CursorWorkerStart,
          "cwd" | "model" | "reasoningEffort" | "cloudSkillRepositories"
        >
      | undefined = options.resumeSessionId
      ? JSON.parse(
          await readFile(join(stateDir, "config.json"), {
            encoding: "utf8",
            signal,
          }),
        )
      : undefined;
    const cwd = stored?.cwd ?? options.cwd;
    const model = options.model ?? stored?.model;
    if (!model) throw new Error("Cursor session is missing its model");
    base.model = model;
    signal.throwIfAborted();
    const discovery = await withMcpTimeout(
      discoverMcpServers(env),
      5_000,
      "Cursor MCP configuration",
    );
    signal.throwIfAborted();
    const context = getRuntimeContext();
    const command: CursorWorkerStart = {
      type: "start",
      sessionId: id,
      resume: !!options.resumeSessionId,
      stateDir,
      cwd,
      trusted: settingsManager.isWorkspaceTrusted(cwd),
      unrestricted:
        (context?.permissionMode ?? permissionMode.getMode()) ===
          "unrestricted" &&
        !context?.workspaceSandbox &&
        !isCommandPolicyProtectionActive() &&
        !isFilePolicyProtectionActive(),
      forwardedSkillRoot: forwardedSkillsId
        ? forwardedSkillsRoot(forwardedSkillsId)
        : undefined,
      cloudSkillRepositories:
        stored?.cloudSkillRepositories ?? options.cloudSkillRepositories,
      model,
      reasoningEffort: options.reasoningEffort ?? stored?.reasoningEffort,
      mcpServers: nativeMcpServers(discovery, "cursor"),
      reminder: withCommandPolicyNotice(options.mcpReminder),
      prompt: options.resumeSessionId
        ? options.prompt
        : withExternalWorkerSessionId(options.prompt, id),
      name: options.sessionName,
    };
    const start = JSON.stringify(command);
    const progress = createCursorProgress(options, sensitive);
    const actor =
      options.actingUserId !== undefined
        ? options.actingUserId
        : getRuntimeActingUserAttribution();
    const workerEnv = { ...env };
    if (typeof actor === "string") workerEnv[ACTING_USER_ID_ENV] = actor;
    else if (actor === null || getRuntimeContext()?.suppressActingUserFallback)
      delete workerEnv[ACTING_USER_ID_ENV];
    watch(120_000, "Cursor startup timed out");
    const running = await spawnManagedWorkloadProcess(
      process.execPath,
      [resolveCursorWorkerPath()],
      {
        cwd,
        env: {
          ...workerEnv,
          ...electronRunAsNodeEnv(process.execPath),
          AGENT_ID: options.parentAgentId,
          LETTA_AGENT_ID: options.parentAgentId,
          LETTA_PARENT_AGENT_ID: options.parentAgentId,
          LETTA_SESSION_ID: id,
          LETTA_CODE_AGENT_ROLE: "subagent",
          [SUBAGENT_DEPTH_ENV]: String(getCurrentSubagentDepth() + 1),
        },
        signal,
      },
    );
    let result: SubagentResult | undefined;
    let stderr = "";
    let workerError: string | undefined;
    let ready = false;
    let requestId = 0;
    const pending = new Map<
      number,
      { resolve: (delivered: boolean) => void; reject: (error: Error) => void }
    >();
    const output = createInterface({ input: running.process.stdout });
    running.process.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    running.process.on("error", (error) => {
      stderr = error.message;
    });
    running.process.stdin.on("error", (error) => {
      workerError = error.message;
      lifetime.abort();
    });
    output.on("line", (line) => {
      if (!line.startsWith("letta-cursor:")) return;
      try {
        const event = JSON.parse(
          line.slice("letta-cursor:".length),
        ) as CursorWorkerEvent;
        if (event.type === "ready") ready = true;
        if (
          event.type === "ended" ||
          event.type === "result" ||
          event.type === "error"
        ) {
          ready = false;
          watch(45_000, "Cursor worker did not exit");
        } else if (ready) watch(900_000, "Cursor run stopped making progress");
        if (event.type === "started") options.onStarted?.(id);
        else if (
          event.type === "text" ||
          event.type === "reasoning" ||
          event.type === "tool" ||
          event.type === "tool_result"
        ) {
          progress.update(event);
        } else if (event.type === "steer") {
          const waiter = pending.get(event.id);
          pending.delete(event.id);
          if (event.error) waiter?.reject(new Error(redact(event.error)));
          else waiter?.resolve(event.delivered);
        } else if (event.type === "error")
          result = {
            ...base,
            success: false,
            report: "",
            error: redact(event.error),
          };
        else if (event.type === "result")
          result = {
            ...base,
            model: event.result.model?.id ?? model,
            totalTokens: event.result.usage?.totalTokens,
            errorCode:
              event.result.error?.code && redact(event.result.error.code),
            success: event.result.status === "finished",
            report: redact(event.result.result ?? ""),
            ...(event.result.status !== "finished"
              ? {
                  error: redact(
                    event.result.error?.message ??
                      `Cursor run ${event.result.status}`,
                  ),
                }
              : {}),
          };
      } catch (error) {
        workerError = String(error);
        lifetime.abort();
      }
    });
    steer = async (prompt) => {
      if (!ready || signal.aborted) return false;
      const request = ++requestId;
      const ack = Promise.withResolvers<boolean>();
      pending.set(request, ack);
      const deadline = setTimeout(
        () =>
          ack.reject(new Error("Cursor steer timed out; delivery is unknown.")),
        30_000,
      );
      try {
        running.process.stdin.write(
          `${JSON.stringify({ type: "steer", id: request, prompt })}\n`,
        );
        return await ack.promise;
      } finally {
        clearTimeout(deadline);
        pending.delete(request);
      }
    };
    try {
      if (!signal.aborted) running.process.stdin.write(`${start}\n`);
      const { exitCode, error } = await running.completion;
      if (error) throw error;
      if (signal.aborted || exitCode !== 0 || !result)
        return {
          ...failure(
            signal.aborted
              ? (timeout ?? workerError ?? "Cursor turn cancelled")
              : stderr || `Cursor exited (${exitCode}) without a result`,
          ),
          report: result?.report ?? "",
        };
      return { ...result, durationMs: Date.now() - startedAt };
    } finally {
      ready = false;
      if (
        running.process.exitCode === null &&
        running.process.signalCode === null
      ) {
        lifetime.abort();
        await running.completion;
      }
      output.close();
      progress.flush();
      for (const waiter of pending.values())
        waiter.reject(
          new Error(
            "Cursor exited before confirming delivery; delivery is unknown.",
          ),
        );
      pending.clear();
    }
  }
}

export function hasActiveCursorTurn(
  parentAgentId: string,
  sessionId: string,
): boolean {
  const sessionKey = key({ parentAgentId }, sessionId);
  return sessions.has(sessionKey) || queued.has(sessionKey);
}

export async function sendCursorMessage(
  options: Omit<CursorTurnOptions, "resumeSessionId"> & { sessionId: string },
  env: NodeJS.ProcessEnv = process.env,
  secrets: Record<string, string> = {},
): Promise<{
  mode: "steered" | "new_turn";
  completion?: Promise<SubagentResult>;
  interrupt?: () => Promise<void>;
}> {
  const sessionKey = key(options, options.sessionId);
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    shutdown.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  const previousLock = locks.get(sessionKey) ?? Promise.resolve();
  const operation = previousLock
    .catch(() => undefined)
    .then(async () => {
      signal.throwIfAborted();
      if (!ownsCursorSession(options.parentAgentId, options.sessionId))
        throw new Error("Cursor session does not belong to this agent");
      const active = sessions.get(sessionKey);
      const tail = queued.get(sessionKey);
      if (
        (!tail || tail.started) &&
        active &&
        (await active.steer(options.prompt))
      )
        return { mode: "steered" as const };
      signal.throwIfAborted();
      const waitingFor =
        tail?.completion ?? active?.completion ?? Promise.resolve();
      const scheduled = waitingFor.then(() => {
        next.started = true;
        return runCursorTurn(
          {
            ...options,
            resumeSessionId: options.sessionId,
            signal,
          },
          env,
          secrets,
        );
      });
      const next = { completion: scheduled, started: false };
      queued.set(sessionKey, next);
      void scheduled.finally(() => {
        if (queued.get(sessionKey) === next) queued.delete(sessionKey);
      });
      const cancelled = new Promise<SubagentResult>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            if (!next.started)
              resolve({
                agentId: `cursor_${options.sessionId}`,
                success: false,
                report: "",
                error: "Cursor follow-up cancelled before start",
              });
          },
          { once: true },
        );
      });
      const completion = Promise.race([scheduled, cancelled]);
      return {
        mode: "new_turn" as const,
        completion,
        interrupt: async () => {
          controller.abort();
          await completion;
        },
      };
    });
  locks.set(sessionKey, operation);
  try {
    return await operation;
  } finally {
    if (locks.get(sessionKey) === operation) locks.delete(sessionKey);
  }
}

export async function listCursorModels(
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<ModelListItem[]> {
  if (!env.CURSOR_API_KEY)
    throw new Error(
      "Cursor is not signed in: add CURSOR_API_KEY to the agent's secrets or the selected computer's environment.",
    );
  const controller = new AbortController();
  const running = await spawnManagedWorkloadProcess(
    process.execPath,
    [resolveCursorWorkerPath()],
    {
      cwd,
      env: { ...env, ...electronRunAsNodeEnv(process.execPath) },
      signal: controller.signal,
    },
  );
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let event: CursorWorkerEvent | undefined;
  let stderr = "";
  const output = createInterface({ input: running.process.stdout });
  output.on("line", (line) => {
    if (!line.startsWith("letta-cursor:")) return;
    try {
      event = JSON.parse(line.slice("letta-cursor:".length));
    } catch {
      event = { type: "error", error: "Cursor did not return a model catalog" };
      controller.abort();
    }
  });
  running.process.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  running.process.on("error", (error) => {
    stderr = error.message;
  });
  running.process.stdin.on("error", () => {});
  running.process.stdin.end(`${JSON.stringify({ type: "models" })}\n`);
  try {
    await running.completion;
  } finally {
    clearTimeout(timer);
    output.close();
  }
  if (event?.type === "models") {
    if (!Array.isArray(event.models))
      throw new Error("Cursor did not return a model catalog");
    return event.models;
  }
  throw new Error(
    scrubSecretsFromString(
      event?.type === "error"
        ? event.error
        : controller.signal.aborted
          ? "Cursor model discovery timed out"
          : `Cursor exited without a model catalog: ${stderr}`,
      { CURSOR_API_KEY: env.CURSOR_API_KEY },
    ),
  );
}

export async function closeCursorSessions(): Promise<void> {
  shutdown.abort();
  shutdown = new AbortController();
  await Promise.all(
    [...sessions.values()].map((session) => session.interrupt()),
  );
  await Promise.all([...queued.values()].map((turn) => turn.completion));
}
