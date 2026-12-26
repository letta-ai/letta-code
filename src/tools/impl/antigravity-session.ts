import type { SubagentResult } from "@/agent/subagents";
import { evaluateFilePolicyGuard } from "@/permissions/file-policy-guard";
import { permissionMode } from "@/permissions/mode";
import { matchCommandInput } from "@/permissions/org-command-policy";
import { getRuntimeContext } from "@/runtime-context";
import {
  createSecretStreamScrubber,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import { isRecord } from "@/utils/type-guards";
import {
  AntigravityRpcError,
  antigravityConfig,
  flattenAntigravityOptions,
  openAntigravitySession,
  withAntigravityAcp,
} from "./antigravity-acp";
import {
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
  formatExternalToolCallArgs,
  toolOutputText,
} from "./external-tool-call";
import { withExternalWorkerSessionId } from "./external-worker-session-prompt";
import {
  persistNativeSessionOwner,
  readNativeSessionOwner,
} from "./native-session-owner";

interface ActiveSession {
  queue: string[];
  closing: boolean;
  steer?: (prompt: string) => boolean;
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

function createTurnProgress(options: Options, secrets: Record<string, string>) {
  const text = createSecretStreamScrubber(secrets);
  const scrub = (value: string) => scrubSecretsFromString(value, secrets);
  const tools = new Map<string, string>();
  const completedTools = new Set<string>();
  let report = "";
  return {
    update(update: Record<string, unknown>) {
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        isRecord(update.content) &&
        update.content.type === "text" &&
        typeof update.content.text === "string"
      ) {
        report += update.content.text;
        const delta = text.push(update.content.text);
        if (delta) emitProgress(options.onText, delta);
      }
      const id = update.toolCallId;
      if (typeof id !== "string") return;
      if (update.sessionUpdate === "tool_call" && !tools.has(id)) {
        const label = update.name ?? update.title;
        const name =
          typeof label === "string" ? scrub(label) : "Antigravity tool";
        tools.set(id, name);
        emitProgress(options.onToolCall, {
          id,
          name,
          args: scrub(formatExternalToolCallArgs(update.rawInput)),
        });
      }
      if (
        (update.status === "completed" || update.status === "failed") &&
        !completedTools.has(id) &&
        tools.has(id)
      ) {
        completedTools.add(id);
        emitProgress(options.onToolResult, {
          id,
          name: tools.get(id),
          isError:
            update.status === "failed" ||
            (isRecord(update.rawOutput) &&
              typeof update.rawOutput.exit_code === "number" &&
              update.rawOutput.exit_code !== 0),
          output: scrub(toolOutputText(update.rawOutput ?? update.content)),
        });
      }
    },
    finish() {
      const tail = text.flush();
      if (tail) emitProgress(options.onText, tail);
      return scrub(report);
    },
  };
}

export async function runAntigravityTurn(
  options: Options,
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
): Promise<SubagentResult> {
  const start = Date.now();
  if (env.GEMINI_API_KEY)
    secrets = { ...secrets, GEMINI_API_KEY: env.GEMINI_API_KEY };
  let sessionId = options.resumeSessionId;
  const state: ActiveSession = { queue: [], closing: false };
  const { signal } = options;
  let trace: Awaited<ReturnType<typeof traceAntigravityLaunch>>;
  try {
    signal?.throwIfAborted();
    const unrestricted =
      (getRuntimeContext()?.permissionMode ?? permissionMode.getMode()) ===
      "unrestricted";
    if (sessionId) {
      const owner = requireOwner(sessionId, options.parentAgentId);
      if (sessions.has(sessionId))
        throw new Error("Antigravity session is already running");
      sessions.set(sessionId, state);
      options = {
        ...options,
        cwd: owner.cwd ?? options.cwd,
        cloudSkillRepositories:
          owner.cloudSkillRepositories ?? options.cloudSkillRepositories,
        forwardedSkillsId: owner.forwardedSkillsId,
        model: options.model ?? owner.model,
      };
    }

    const launchEnv = { ...env, LETTA_SESSION_ID: sessionId };
    trace = await traceAntigravityLaunch(
      options.traceContext,
      launchEnv,
      sessionId,
    );
    signal?.throwIfAborted();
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
      const { setup, liveSteering, canClose } = await openAntigravitySession(
        client,
        options.cwd,
        !!env.GEMINI_API_KEY,
        sessionId,
      );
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
      let rejectCancelled: (reason: unknown) => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        rejectCancelled = reject;
      });
      const cancel = () => {
        state.closing = true;
        client.notify("session/cancel", { sessionId: id });
        cancelTimer = setTimeout(() => rejectCancelled(signal?.reason), 3_000);
      };

      try {
        signal?.throwIfAborted();
        let selectedModel = options.model;
        if (!options.resumeSessionId) {
          if (selectedModel === undefined) {
            const modelConfig = antigravityConfig(setup, "model");
            if (modelConfig) {
              const topModel = flattenAntigravityOptions(modelConfig.options)
                .map((option) => option.value)
                .find(
                  (value): value is string =>
                    typeof value === "string" && value.length > 0,
                );
              if (topModel && topModel !== modelConfig.currentValue) {
                await client.request("session/set_config_option", {
                  sessionId: id,
                  configId: modelConfig.id,
                  value: topModel,
                });
                selectedModel = topModel;
              }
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
        if (
          !unrestricted &&
          mode &&
          flattenAntigravityOptions(mode?.options).some(
            (entry) => entry.value === "accept-edits",
          )
        ) {
          await client.request("session/set_config_option", {
            sessionId: id,
            configId: mode.id,
            value: "accept-edits",
          });
        }
        if (options.model) {
          const model = antigravityConfig(setup, "model");
          const offeredConfigModels = flattenAntigravityOptions(model?.options)
            .map((entry) => entry.value)
            .filter(
              (value): value is string =>
                typeof value === "string" && value.length > 0,
            );
          const legacyModels = isRecord(setup.models)
            ? setup.models.availableModels
            : undefined;
          const offeredLegacyModels = Array.isArray(legacyModels)
            ? legacyModels
                .filter(isRecord)
                .map((entry) => entry.modelId)
                .filter(
                  (value): value is string =>
                    typeof value === "string" && value.length > 0,
                )
            : [];
          const useLegacy =
            !model ||
            (offeredLegacyModels.includes(options.model) &&
              !offeredConfigModels.includes(options.model));
          try {
            if (useLegacy) {
              await client.request("session/set_model", {
                sessionId: id,
                modelId: options.model,
              });
            } else {
              await client.request("session/set_config_option", {
                sessionId: id,
                configId: model.id,
                value: options.model,
              });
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
          if (!thinking)
            throw new Error(
              "This Antigravity ACP session does not support reasoning_effort",
            );
          await client.request("session/set_config_option", {
            sessionId: id,
            configId: thinking.id,
            value: options.reasoningEffort,
          });
        }
        signal?.throwIfAborted();

        let progress = createTurnProgress(options, secrets);
        let denied = false;
        client.onUpdate = (params) => {
          if (params.sessionId === id && isRecord(params.update))
            progress.update(params.update);
        };
        client.onPermission = (params) => {
          if (params.sessionId !== id || signal?.aborted)
            return { outcome: "cancelled" };
          if (
            isRecord(params.toolCall) &&
            typeof params.toolCall.toolCallId === "string" &&
            params.toolCall.toolCallId.startsWith("interaction_")
          )
            return { outcome: "cancelled" };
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

        const prompt = (value: string) =>
          client.request(
            "session/prompt",
            {
              sessionId: id,
              prompt: [{ type: "text", text: value }],
            },
            0,
          );
        const initialPrompt = options.resumeSessionId
          ? options.prompt
          : withExternalWorkerSessionId(options.prompt, id);
        let next = [withCommandPolicyNotice(options.mcpReminder), initialPrompt]
          .filter(Boolean)
          .join("\n\n");
        let report = "";
        let supportsSteering = liveSteering;
        signal?.addEventListener("abort", cancel, { once: true });
        let started = false;
        while (true) {
          let steering:
            | Promise<Record<string, unknown> | undefined>
            | undefined;
          const snapshot = await snapshotAntigravityTurn(launchEnv, id);
          signal?.throwIfAborted();
          const turn = prompt(next);
          state.steer = (value) => {
            if (!supportsSteering || steering || state.queue.length)
              return false;
            steering = prompt(value).catch((error: unknown) => {
              if (
                error instanceof AntigravityRpcError &&
                (error.code === -32601 ||
                  /already (running|in progress)|busy|waiting for a permission or question answer|steering.*not supported/i.test(
                    error.message,
                  ))
              ) {
                if (
                  error.code === -32601 ||
                  /steering.*not supported/i.test(error.message)
                )
                  supportsSteering = false;
                state.queue.unshift(value);
                return undefined;
              }
              throw error;
            });
            void steering.catch(() => {});
            return true;
          };
          if (!started) {
            started = true;
            emitProgress(options.onStarted, `antigravity_${id}`);
          }
          const result = await Promise.race([turn, cancelled]);
          state.steer = undefined;
          const steered =
            steering && (await Promise.race([steering, cancelled]));
          signal?.throwIfAborted();
          if (
            (result.stopReason === "cancelled" && !steered) ||
            steered?.stopReason === "cancelled"
          )
            throw new Error("Antigravity turn cancelled");
          report = progress.finish();
          const turnError = await antigravityTurnError(
            snapshot,
            steered?.stopReason ?? result.stopReason,
            report,
          );
          signal?.throwIfAborted();
          if (turnError) throw new Error(turnError);
          if (!report.trim() && denied)
            throw new Error("Antigravity tool permission denied");
          const queued = state.queue.shift();
          if (queued === undefined) break;
          next = queued;
          denied = false;
          progress = createTurnProgress(options, secrets);
        }
        state.closing = true;
        return {
          model: selectedModel,
          agentId: `antigravity_${id}`,
          runtimeSessionId: id,
          report,
          success: true,
          durationMs: Date.now() - start,
        };
      } finally {
        state.closing = true;
        signal?.removeEventListener("abort", cancel);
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
    return {
      model: options.model,
      report: "",
      agentId: options.parentAgentId,
      success: false,
      error: scrubSecretsFromString(
        error instanceof Error ? error.message : String(error),
        secrets,
      ),
      durationMs: Date.now() - start,
    };
  } finally {
    if (sessionId && sessions.get(sessionId) === state)
      sessions.delete(sessionId);
    await trace?.close().catch(() => {});
  }
}

export function hasActiveAntigravityTurn(
  parentAgentId: string,
  sessionId: string,
): boolean {
  requireOwner(sessionId, parentAgentId);
  return sessions.has(sessionId);
}

export function sendAntigravityMessage(
  options: Options & { resumeSessionId: string },
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
) {
  const id = options.resumeSessionId;
  requireOwner(id, options.parentAgentId);
  const active = sessions.get(id);
  if (active) {
    if (active.closing)
      throw new Error(
        "Antigravity session is finishing; retry after completion",
      );
    options.signal?.throwIfAborted();
    const queued = !active.steer?.(options.prompt);
    if (queued) active.queue.push(options.prompt);
    return { mode: "steered" as const, queued };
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
