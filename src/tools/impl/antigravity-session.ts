import type { SubagentResult } from "@/agent/subagents";
import { evaluateFilePolicyGuard } from "@/permissions/file-policy-guard";
import { permissionMode } from "@/permissions/mode";
import { matchCommandInput } from "@/permissions/org-command-policy";
import { getRuntimeContext } from "@/runtime-context";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { confirmProcessExit } from "@/utils/confirm-process-exit";
import { getErrorMessage } from "@/utils/error";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";
import { isRecord } from "@/utils/type-guards";
import {
  AntigravityRpcError,
  antigravityConfig,
  antigravityModelOptions,
  flattenAntigravityOptions,
  openAntigravitySession,
  withAntigravityAcp,
} from "./antigravity-acp";
import { createTurnProgress } from "./antigravity-progress";
import {
  antigravitySteerConsumed,
  antigravityTurnError,
  snapshotAntigravityTurn,
} from "./antigravity-turn-outcome";
import { withCommandPolicyNotice } from "./external-command-policy";
import { traceAntigravityLaunch } from "./external-llm-trace-launch";
import type { ExternalTraceContext } from "./external-llm-trace-session";
import { resolveExternalCodingAgentSkillRoots } from "./external-skill-workspaces";
import {
  type ExternalWorkerListeners,
  emitProgress,
} from "./external-tool-call";
import { withExternalWorkerSessionId } from "./external-worker-session-prompt";
import {
  persistNativeSessionOwner,
  readNativeSessionOwner,
} from "./native-session-owner";

interface Followup {
  prompt: string;
  images?: Base64ImageContentPart[];
  resolve: (result: SubagentResult) => void;
}

interface ActiveSession {
  parentAgentId: string;
  controller: AbortController;
  closed: Promise<void>;
  pending: Set<Followup>;
  queue: Followup[];
  closing: boolean;
  steer?: (message: Followup) => boolean;
}

const sessions = new Map<string, ActiveSession>();
const sessionPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

interface Options extends ExternalWorkerListeners {
  traceContext?: ExternalTraceContext;
  cwd: string;
  cloudSkillRepositories?: string[];
  forwardedSkillsId?: string;
  parentAgentId: string;
  parentConversationId?: string;
  prompt: string;
  images?: Base64ImageContentPart[];
  model?: string;
  reasoningEffort?: string;
  resumeSessionId?: string;
  mcpReminder?: string;
  signal?: AbortSignal;
  onStarted?: (agentId: string) => void;
}

function requireOwner(id: string, agentId: string) {
  const owner = sessionPattern.test(id)
    ? readNativeSessionOwner("antigravity", id)
    : undefined;
  if (owner?.agentId !== agentId)
    throw new Error("Antigravity session does not belong to this agent");
  return owner;
}

export async function runAntigravityTurn(
  options: Options,
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
): Promise<SubagentResult> {
  const start = Date.now();
  if (env.GEMINI_API_KEY)
    secrets = { ...secrets, GEMINI_API_KEY: env.GEMINI_API_KEY };
  let sessionId: string | undefined;
  const closed = Promise.withResolvers<void>();
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const state: ActiveSession = {
    parentAgentId: options.parentAgentId,
    controller,
    closed: closed.promise,
    pending: new Set(),
    queue: [],
    closing: false,
  };
  const markClosing = () => {
    state.closing = true;
  };
  signal.addEventListener("abort", markClosing, { once: true });
  let selectedModel = options.model;
  const reports: string[] = [];
  const scrubError = (error: unknown) =>
    scrubSecretsFromString(getErrorMessage(error), secrets);
  const failed = (error: unknown): SubagentResult => ({
    model: selectedModel,
    report: reports.join("\n\n"),
    agentId: sessionId ? `antigravity_${sessionId}` : options.parentAgentId,
    runtimeSessionId: sessionId,
    success: false,
    error: scrubError(error),
    durationMs: Date.now() - start,
  });
  let trace: Awaited<ReturnType<typeof traceAntigravityLaunch>>;
  try {
    signal.throwIfAborted();
    const unrestricted =
      (getRuntimeContext()?.permissionMode ?? permissionMode.getMode()) ===
      "unrestricted";
    if (options.resumeSessionId) {
      const owner = requireOwner(
        options.resumeSessionId,
        options.parentAgentId,
      );
      const previous = sessions.get(options.resumeSessionId);
      if (previous && !previous.closing)
        throw new Error("Antigravity session is already running");
      sessionId = options.resumeSessionId;
      sessions.set(sessionId, state);
      if (previous) {
        await previous.closed;
        signal.throwIfAborted();
      }
      options = {
        ...options,
        cwd: owner.cwd ?? options.cwd,
        cloudSkillRepositories:
          owner.cloudSkillRepositories ?? options.cloudSkillRepositories,
        forwardedSkillsId: owner.forwardedSkillsId,
        model: options.model ?? owner.model,
        reasoningEffort:
          options.reasoningEffort ??
          (options.model && options.model !== owner.model
            ? undefined
            : owner.reasoningEffort),
      };
    }

    const launchEnv = { ...env, LETTA_SESSION_ID: sessionId };
    trace = await traceAntigravityLaunch(
      options.traceContext,
      launchEnv,
      sessionId,
    );
    signal.throwIfAborted();
    const workspace = {
      cwd: options.cwd,
      skillRoots: resolveExternalCodingAgentSkillRoots(
        options.cwd,
        options.cloudSkillRepositories,
        env,
        "antigravity",
        options.forwardedSkillsId,
      ),
    };
    const authMethod = env.GEMINI_API_KEY ? "gemini-api-key" : "oauth-personal";
    return await withAntigravityAcp(workspace, launchEnv, async (client) => {
      const { setup, liveSteering, canClose, supportsImages } =
        await openAntigravitySession(
          client,
          options.cwd,
          !!env.GEMINI_API_KEY,
          sessionId,
          signal,
          launchEnv,
        ).catch((error) => {
          markClosing();
          throw error;
        });
      if (
        sessionId &&
        typeof setup.cwd === "string" &&
        setup.cwd !== options.cwd
      )
        throw new Error("Antigravity resumed a different workspace");
      const id = sessionId ?? setup.sessionId;
      if (
        typeof id !== "string" ||
        !sessionPattern.test(id) ||
        (setup.sessionId !== undefined && id !== setup.sessionId) ||
        (sessions.has(id) && sessions.get(id) !== state)
      )
        throw new Error("Invalid Antigravity conversation ID");
      sessionId = id;
      trace?.setSessionId(id);

      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const cancelled = new AbortController();
      const cancel = () => {
        client.notify("session/cancel", { sessionId: id });
        cancelTimer = setTimeout(() => cancelled.abort(signal.reason), 3_000);
      };

      try {
        signal.throwIfAborted();
        const configure = async (
          method: string,
          params: Record<string, string>,
        ) => {
          const result = await client.request(
            method,
            {
              sessionId: id,
              ...params,
            },
            undefined,
            signal,
          );
          if (Array.isArray(result.configOptions))
            setup.configOptions = result.configOptions;
        };
        const setConfig = (configId: string, value: string) =>
          configure("session/set_config_option", { configId, value });
        const { current, config, offered } = antigravityModelOptions(setup);
        selectedModel =
          options.model ?? (typeof current === "string" ? current : undefined);
        if (!options.resumeSessionId) {
          if (options.model === undefined) {
            const topModel = offered[0]?.id;
            if (config && topModel && topModel !== current) {
              await setConfig(config.id, topModel);
              selectedModel = topModel;
            }
          }
          persistNativeSessionOwner("antigravity", id, {
            agentId: options.parentAgentId,
            conversationId: options.parentConversationId ?? "default",
            cwd: options.cwd,
            cloudSkillRepositories: options.cloudSkillRepositories,
            forwardedSkillsId: options.forwardedSkillsId,
            model: selectedModel,
            reasoningEffort: options.reasoningEffort,
          });
          requireOwner(id, options.parentAgentId);
        }
        sessions.set(id, state);
        const mode = antigravityConfig(setup, "mode");
        if (!unrestricted && mode) {
          const modes = flattenAntigravityOptions(mode.options);
          const safeMode = ["accept-edits", "auto_edit", "default"].find(
            (value) => modes.some((entry) => entry.value === value),
          );
          if (safeMode && mode.currentValue !== safeMode)
            await setConfig(mode.id, safeMode);
        }
        if (options.model) {
          const {
            config: model,
            offered,
            legacy,
          } = antigravityModelOptions(setup);
          const offeredConfigModels = offered.map((entry) => entry.id);
          const offeredLegacyModels = legacy.map((entry) => entry.id);
          const useLegacy =
            !model ||
            (offeredLegacyModels.includes(options.model) &&
              !offeredConfigModels.includes(options.model));
          try {
            if (useLegacy) {
              await configure("session/set_model", {
                modelId: options.model,
              });
            } else if (model.currentValue !== options.model) {
              await setConfig(model.id, options.model);
            }
          } catch (error) {
            if (!(error instanceof AntigravityRpcError)) throw error;
            const available =
              offeredConfigModels.length > 0
                ? offeredConfigModels
                : offeredLegacyModels;
            throw new AntigravityRpcError(
              `Antigravity rejected model "${options.model}" (auth: ${authMethod}; available models: ${available.length > 0 ? available.join(", ") : "none"}): ${error.message}`,
              error.code,
            );
          }
        }
        if (options.reasoningEffort !== undefined) {
          const thinking = antigravityConfig(setup, "thought_level");
          const levels = flattenAntigravityOptions(thinking?.options);
          if (
            levels.length &&
            !levels.some((entry) => entry.value === options.reasoningEffort)
          )
            throw new Error(
              `Thinking level ${options.reasoningEffort} is not offered`,
            );
          await setConfig(
            thinking?.id ?? "thought_level",
            options.reasoningEffort,
          );
        }
        signal.throwIfAborted();

        let denied = false;
        client.onPermission = (params) => {
          if (params.sessionId !== id || signal.aborted)
            return { outcome: "cancelled" };
          if (
            isRecord(params.toolCall) &&
            typeof params.toolCall.toolCallId === "string" &&
            params.toolCall.toolCallId.startsWith("interaction_")
          ) {
            denied = true;
            return { outcome: "cancelled" };
          }
          const choices = Array.isArray(params.options)
            ? params.options.filter(isRecord)
            : [];
          const call = isRecord(params.toolCall) ? params.toolCall : {};
          const input = isRecord(call.rawInput)
            ? call.rawInput
            : isRecord(call.input)
              ? call.input
              : {};
          const blocked = [
            input.command,
            input.cmd,
            input.CommandLine,
            call.command,
            call.cmd,
            call.rawInput,
            call.title,
          ].some(
            (value) =>
              matchCommandInput(value) ||
              evaluateFilePolicyGuard("Bash", { command: value }, options.cwd),
          );
          const kind = unrestricted && !blocked ? "allow_once" : "reject_once";
          const choice = choices.find(
            (entry) =>
              entry.kind === kind && typeof entry.optionId === "string",
          );
          denied ||= kind === "reject_once" || !choice;
          return choice
            ? { outcome: "selected", optionId: choice.optionId }
            : { outcome: "cancelled" };
        };

        const prompt = (value: string, images?: Base64ImageContentPart[]) =>
          client.request(
            "session/prompt",
            {
              sessionId: id,
              prompt: [
                { type: "text", text: value },
                ...(supportsImages && images
                  ? images.map(({ source }) => ({
                      type: "image",
                      mimeType: source.media_type,
                      data: source.data,
                    }))
                  : []),
              ],
            },
            "activity",
            cancelled.signal,
          );
        const followupErrors: string[] = [];
        const settle = (message: Followup, report: string, error?: string) => {
          state.pending.delete(message);
          message.resolve({
            agentId: `antigravity_${id}`,
            runtimeSessionId: id,
            report,
            success: !error,
            error,
          });
          if (error && error !== report.trim())
            followupErrors.push(`Antigravity follow-up failed: ${error}`);
        };
        const initialPrompt = options.resumeSessionId
          ? options.prompt
          : withExternalWorkerSessionId(options.prompt, id);
        const first = [
          withCommandPolicyNotice(options.mcpReminder),
          initialPrompt,
        ]
          .filter(Boolean)
          .join("\n\n");
        let supportsSteering = liveSteering;
        signal.addEventListener("abort", cancel, { once: true });
        const steer = async (message: Followup) => {
          try {
            const snapshot = await snapshotAntigravityTurn(launchEnv, id);
            if (!state.steer || signal.aborted) {
              state.queue.unshift(message);
              return undefined;
            }
            const result = await prompt(message.prompt, message.images);
            const error = await antigravityTurnError(
              undefined,
              result.stopReason,
              "",
            );
            if (error) settle(message, "", error);
            return error ? undefined : { message, snapshot };
          } catch (error) {
            const unsupported =
              error instanceof AntigravityRpcError &&
              (error.code === -32601 ||
                /steering.*not supported/i.test(error.message));
            if (unsupported) supportsSteering = false;
            if (
              unsupported ||
              (error instanceof AntigravityRpcError &&
                /already (running|in progress)|busy|waiting for a permission or question answer/i.test(
                  error.message,
                ))
            ) {
              state.queue.unshift(message);
            } else {
              settle(message, "", scrubError(error));
            }
            return undefined;
          }
        };
        let primaryError: string | undefined;
        let next: Followup | undefined;
        do {
          let steering: ReturnType<typeof steer> | undefined;
          const snapshot = await snapshotAntigravityTurn(launchEnv, id);
          signal.throwIfAborted();
          const progress = createTurnProgress(options, secrets, controller);
          client.onUpdate = (params) => {
            if (
              params.sessionId === id &&
              isRecord(params.update) &&
              !(isRecord(params._meta) && params._meta.isReplay === true)
            )
              progress.update(params.update);
          };
          const turn = next
            ? prompt(next.prompt, next.images)
            : prompt(first, options.images);
          state.steer = (message) => {
            if (
              !progress.hasActivity ||
              !supportsSteering ||
              steering ||
              state.queue.length
            )
              return false;
            steering = steer(message);
            return true;
          };
          if (!next) emitProgress(options.onStarted, `antigravity_${id}`);
          let report: string;
          let turnError: string | undefined;
          let stopReason: unknown;
          let steered: Awaited<typeof steering>;
          try {
            try {
              const result = await turn;
              stopReason = result.stopReason;
            } catch (error) {
              if (!(error instanceof AntigravityRpcError)) throw error;
              turnError = scrubError(error);
            }
            state.steer = undefined;
            steered = await steering;
            if (
              steered &&
              stopReason === "cancelled" &&
              !signal.aborted &&
              (await antigravitySteerConsumed(
                steered.snapshot,
                steered.message.prompt,
              ))
            )
              stopReason = "end_turn";
            if (stopReason === "end_turn") await progress.drain(signal);
          } finally {
            client.onUpdate = undefined;
            report = progress.finish();
            if (report) reports.push(report);
          }
          signal.throwIfAborted();
          turnError ??= await antigravityTurnError(
            snapshot,
            stopReason,
            report,
          );
          if (!report.trim())
            turnError ??= denied
              ? "Antigravity tool permission denied"
              : "Antigravity ended the turn without an answer";
          signal.throwIfAborted();
          if (steered)
            settle(steered.message, "", turnError && scrubError(turnError));
          if (next) settle(next, report, turnError && scrubError(turnError));
          else primaryError = turnError;
          reports.push(...followupErrors.splice(0));
          next = state.queue.shift();
          denied = false;
        } while (next);
        if (primaryError) return failed(primaryError);
        return {
          model: selectedModel,
          agentId: `antigravity_${id}`,
          runtimeSessionId: id,
          report: reports.join("\n\n"),
          success: true,
          durationMs: Date.now() - start,
        };
      } finally {
        state.closing = true;
        signal.removeEventListener("abort", cancel);
        clearTimeout(cancelTimer);
        client.onUpdate = undefined;
        client.onPermission = undefined;
        if (canClose)
          await client
            .request("session/close", { sessionId: id }, 1_000)
            .catch(() => {});
      }
    });
  } catch (error) {
    const result = failed(error);
    for (const message of state.pending)
      message.resolve({ ...result, report: "" });
    return result;
  } finally {
    if (sessionId && sessions.get(sessionId) === state)
      sessions.delete(sessionId);
    signal.removeEventListener("abort", markClosing);
    closed.resolve();
    await trace?.close().catch(() => {});
  }
}

export function hasActiveAntigravityTurn(
  parentAgentId: string,
  sessionId: string,
): boolean {
  const state = sessions.get(sessionId);
  return state?.parentAgentId === parentAgentId && !state.closing;
}

export async function stopAntigravitySession(
  sessionId: string,
): Promise<boolean> {
  const state = sessions.get(sessionId);
  if (!state) return false;
  state.closing = true;
  state.controller.abort(new Error("Stopped by parent"));
  await confirmProcessExit(state.closed, "Antigravity");
  return true;
}

export function sendAntigravityMessage(
  options: Options & { resumeSessionId: string },
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
) {
  const id = options.resumeSessionId;
  requireOwner(id, options.parentAgentId);
  const active = sessions.get(id);
  if (active && !active.closing) {
    options.signal?.throwIfAborted();
    const { promise: completion, resolve } =
      Promise.withResolvers<SubagentResult>();
    const message = { prompt: options.prompt, images: options.images, resolve };
    active.pending.add(message);
    const queued = !active.steer?.(message);
    if (queued) active.queue.push(message);
    return { mode: "steered" as const, queued, completion };
  }
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const completion = runAntigravityTurn({ ...options, signal }, env, secrets);
  return {
    mode: "resumed" as const,
    completion,
    interrupt: async () => {
      controller.abort();
      await completion;
    },
  };
}
