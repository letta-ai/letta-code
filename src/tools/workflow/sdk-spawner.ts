import {
  getCachedModelProviderType,
  getModelProviderType,
} from "@/agent/available-models";
import { getModelUpdateArgs } from "@/agent/model";
import { buildModelSettings } from "@/agent/modify";
import { loadPreloadedSkills } from "@/agent/preloaded-skills";
import { getBackend } from "@/backend";
import { getAvailableModToolsRegistry } from "@/mods/tool-registry";
import type { RuntimePermissionMode } from "@/runtime-context";
import { TOOL_DEFINITIONS } from "@/tools/tool-definitions";
import { getInternalToolName } from "@/tools/tool-name-mapping";
import { assertWorkflowModelAllowed } from "@/tools/workflow/model-allowlist";
import { priceUsageEvent } from "@/usage/cost";
import { isRecord } from "@/utils/type-guards";
import type {
  AgentCallOptions,
  SdkClient,
  SdkQuery,
  SubagentOutcome,
  SubagentRequest,
  SubagentSpawner,
  SubagentSpawnHooks,
  SubagentUsage,
} from "./types.ts";

export interface SdkSpawnerConfig {
  parentAgentId: string;
  model: string;
  modelIdentifier?: string;
  resolveModel?: (identifier: string) => string | null;
  allowedModels?: readonly string[];
  allowedTools?: string[];
  defaultWorkerTools?: string[];
  parentToolNames?: string[];
  agentScopedToolNames?: string[];
  permissionMode?: RuntimePermissionMode;
  cwd?: string;
  localModelCatalog?: boolean;
  parentModel?: string | null;
  parentModelSettings?: Record<string, unknown>;
  parentContextWindowLimit?: number | null;
  supportsAgentFreeResume?: boolean;
  verifyPersistedRuns?: boolean;
  stopDrainMs?: number;
  retrieveConversation?: (id: string) => Promise<WorkerConversation>;
  latestRun?: (id: string) => Promise<WorkerRun | null>;
}

export interface WorkerConversation {
  agent_id: string | null;
  parent_agent_id?: string | null;
  model?: string | null;
}

export interface WorkerRun {
  id: string;
  conversation_id?: string | null;
  status?: string;
  completed_at?: string | null;
}

async function latestWorkerRun(
  conversationId: string,
): Promise<WorkerRun | null> {
  return getBackend().latestConversationRun(conversationId);
}

async function retrieveWorkerConversation(
  id: string,
): Promise<WorkerConversation> {
  return getBackend().retrieveConversation(id) as Promise<WorkerConversation>;
}

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_SETTLE_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_SUBAGENT_TOOL_CALLS = 1000;
export const STOP_DRAIN_MS = 5_000;
export const MAX_IDENTICAL_TOOL_CALLS = 3;

const SUBAGENT_PREAMBLE = `You are a subagent inside a deterministic workflow. \
You are not talking to a human: your final output is consumed by a script. \
Return raw data with no preamble, no markdown framing, and no questions.`;

export const JSON_PREAMBLE = `Your final message must be a single JSON value and \
nothing else: no prose, no markdown code fence.`;

export function parseJsonReply(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return JSON.parse(fenced?.[1] ?? trimmed);
}

interface TrackedToolCall {
  name: string;
  lastInput: unknown;
  raw?: string;
  complete?: unknown;
}

function asArgumentObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function argumentFragment(
  input: unknown,
  rawArguments: string | undefined,
): string | undefined {
  if (typeof rawArguments === "string" && rawArguments.length > 0) {
    return rawArguments;
  }
  const wrapped = asArgumentObject(input);
  if (wrapped && Object.keys(wrapped).length === 1) {
    const raw = wrapped.raw;
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return undefined;
}

function stringifyArguments(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function recordArgumentFragment(
  call: TrackedToolCall,
  input: unknown,
  rawArguments: string | undefined,
): void {
  const fragment = argumentFragment(input, rawArguments);
  if (fragment !== undefined) {
    call.raw = call.raw === undefined ? fragment : call.raw + fragment;
    call.complete = undefined;
    return;
  }
  if (call.complete === undefined && call.raw === undefined) {
    const decoded = asArgumentObject(input);
    if (decoded && Object.keys(decoded).length > 0) {
      call.complete = decoded;
    }
  }
}

function createToolCallGuard(maxToolCalls: number): {
  onCall(
    id: string,
    name: string,
    input: unknown,
    rawArguments?: string,
  ): string | null;
  onResult(id: string): string | null;
} {
  const calls = new Map<string, TrackedToolCall>();
  const judged = new Set<string>();
  let lastKey = "";
  let repeats = 0;
  return {
    onCall(id, name, input, rawArguments) {
      let call = calls.get(id);
      const first = call === undefined;
      if (!call) {
        call = { name: name || "?", lastInput: input };
        calls.set(id, call);
      }
      if (name && name !== "?") call.name = name;
      call.lastInput = input;
      recordArgumentFragment(call, input, rawArguments);
      if (first && calls.size > maxToolCalls) {
        return `subagent exceeded ${maxToolCalls} tool calls`;
      }
      return null;
    },
    onResult(id) {
      const call = calls.get(id);
      if (!call || judged.has(id)) return null;
      judged.add(id);
      const identity =
        call.complete !== undefined
          ? stringifyArguments(call.complete)
          : (call.raw ?? stringifyArguments(call.lastInput));
      const key = `${call.name}:${identity}`;
      repeats = key === lastKey ? repeats + 1 : 1;
      lastKey = key;
      if (repeats >= MAX_IDENTICAL_TOOL_CALLS) {
        return `subagent repeated the identical ${call.name} call ${repeats} times`;
      }
      return null;
    },
  };
}

interface DrainedTurn {
  finalText: string;
  success: boolean;
  error?: string;
  structuredOutput?: unknown;
  usage: SubagentUsage;
}

interface RunningUsage {
  tokens: Omit<SubagentUsage, "costUsd">;
  costUsd?: number;
  unpriced?: boolean;
}

const USAGE_TOKEN_FIELDS = [
  ["totalTokens", "total_tokens"],
  ["promptTokens", "prompt_tokens"],
  ["completionTokens", "completion_tokens"],
  ["cachedInputTokens", "cached_input_tokens"],
  ["cacheWriteTokens", "cache_write_tokens"],
  ["cacheWrite1hTokens", "cache_write_1h_tokens"],
] as const;

const PROVIDER_STEP_STATUSES = new Set([
  "SENDING_API_REQUEST",
  "WAITING_FOR_API_RESPONSE",
  "PROCESSING_API_RESPONSE",
]);

interface StepState {
  inFlight: boolean;
  hasNonTerminalTool: boolean;
  hasUsage: boolean;
  onStepEnd?: () => void;
}

function runningCost(usage: RunningUsage): number | null | undefined {
  return usage.unpriced ? null : usage.costUsd;
}

function snapshotUsage(usage: RunningUsage): SubagentUsage {
  const costUsd = runningCost(usage);
  return {
    ...usage.tokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function recordUsage(
  event: Record<string, unknown> | undefined,
  usage: RunningUsage,
): boolean {
  if (!event || event.message_type !== "usage_statistics") return false;
  for (const [key, field] of USAGE_TOKEN_FIELDS) {
    const count = event[field];
    if (typeof count === "number" && Number.isFinite(count)) {
      usage.tokens[key] = (usage.tokens[key] ?? 0) + count;
    }
  }
  const cost = event.api_cost_usd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
    usage.costUsd = (usage.costUsd ?? 0) + cost;
  } else {
    usage.unpriced = true;
  }
  return true;
}

async function drainTurn(
  query: SdkQuery,
  usage: RunningUsage,
  step: StepState,
  stop: (reason: string) => void,
  maxToolCalls: number,
  onUsage: SubagentSpawnHooks["onUsage"],
  onStarted: SubagentSpawnHooks["onStarted"],
  model: string,
  hasSchema: boolean,
  checkBudget: (startingNewStep?: boolean) => void,
): Promise<DrainedTurn> {
  let assistantText = "";
  let resultText: string | undefined;
  let success = false;
  let error: string | undefined;
  let structuredOutput: unknown;
  let startedNotified = false;
  const guard = createToolCallGuard(maxToolCalls);
  for await (const message of query) {
    const id = query.conversationId ?? message.conversationId;
    if (!startedNotified && id) {
      startedNotified = true;
      onStarted?.(id);
    }
    if (message.type === "loop_status" && typeof message.status === "string") {
      if (message.status === "SENDING_API_REQUEST" && !step.inFlight) {
        checkBudget(step.hasUsage);
        step.hasNonTerminalTool = false;
        step.hasUsage = false;
      }
      step.inFlight = PROVIDER_STEP_STATUSES.has(message.status);
      if (!step.inFlight) step.onStepEnd?.();
    }
    if (message.type === "assistant") assistantText += message.content ?? "";
    if (message.type === "stream_event") {
      if (message.event) message.event = priceUsageEvent(message.event, model);
      if (recordUsage(message.event, usage)) {
        onUsage?.(usage.tokens.totalTokens ?? 0, runningCost(usage));
        step.hasUsage = true;
        step.inFlight = false;
        step.onStepEnd?.();
      }
    }
    if (message.type === "tool_call") {
      if (!hasSchema || message.toolName !== "StructuredOutput") {
        step.hasNonTerminalTool = true;
      }
      const reason = guard.onCall(
        message.toolCallId ?? "",
        message.toolName ?? "?",
        message.toolInput,
        message.rawArguments,
      );
      if (reason) stop(reason);
    }
    if (message.type === "tool_result") {
      const reason = guard.onResult(message.toolCallId ?? "");
      if (reason) stop(reason);
    }
    if (message.type === "result") {
      success = message.success === true;
      resultText = message.result;
      error = message.errorDetail ?? message.error ?? message.errorCode;
      structuredOutput = message.structuredOutput;
    }
    checkBudget();
  }
  return {
    finalText: (resultText ?? assistantText).trim(),
    success,
    error,
    structuredOutput,
    usage: snapshotUsage(usage),
  };
}

async function buildWorkerModelOptions(
  options: AgentCallOptions,
  model: string,
  config: SdkSpawnerConfig,
): Promise<Record<string, unknown>> {
  const sameModel = model === (config.parentModel ?? config.model);
  const preset =
    sameModel || options.conversationId
      ? undefined
      : (getModelUpdateArgs(options.model ?? config.modelIdentifier) ??
        getModelUpdateArgs(model));
  if (preset) {
    const updateArgs = { ...preset };
    if (options.effort) {
      updateArgs.reasoning_effort = options.effort;
      updateArgs.enable_reasoner = options.effort !== "none";
      if (typeof updateArgs.thinking_budget === "number") {
        if (options.effort === "none") updateArgs.thinking_budget = 0;
        else delete updateArgs.thinking_budget;
      }
    }
    const resolveProvider =
      !config.localModelCatalog &&
      updateArgs.provider_type === undefined &&
      !model.startsWith("openai/");
    if (resolveProvider) {
      updateArgs.provider_type = getCachedModelProviderType(model);
    }
    let modelSettings = buildModelSettings(
      model,
      updateArgs,
      config.localModelCatalog,
    );
    if (resolveProvider && modelSettings.provider_type === "openai") {
      const providerType = await getModelProviderType(model).catch(
        () => undefined,
      );
      if (providerType) {
        modelSettings = buildModelSettings(model, {
          ...updateArgs,
          provider_type: providerType,
        });
      }
    }
    if (
      config.localModelCatalog &&
      typeof preset.max_output_tokens === "number"
    ) {
      modelSettings = {
        ...modelSettings,
        max_tokens: preset.max_output_tokens,
      };
    }
    return {
      modelSettings,
      ...(typeof preset.context_window === "number"
        ? { contextWindowLimit: preset.context_window }
        : {}),
    };
  }

  const inherited = sameModel ? config.parentModelSettings : undefined;
  const modelSettings = options.effort
    ? await applyWorkerEffort(
        model,
        options.effort,
        inherited,
        config.localModelCatalog,
      )
    : inherited;
  return {
    ...(modelSettings && Object.keys(modelSettings).length > 0
      ? { modelSettings }
      : {}),
    ...(sameModel && config.parentContextWindowLimit !== undefined
      ? { contextWindowLimit: config.parentContextWindowLimit }
      : {}),
  };
}

async function applyWorkerEffort(
  model: string,
  effort: string,
  inherited: Record<string, unknown> | undefined,
  localModelCatalog = false,
): Promise<Record<string, unknown>> {
  if (localModelCatalog) {
    const settings: Record<string, unknown> = {
      ...inherited,
      reasoning_effort: effort,
    };
    delete settings.effort;
    if (isRecord(settings.reasoning)) {
      const reasoning = { ...settings.reasoning };
      delete reasoning.reasoning_effort;
      delete settings.reasoning;
      if (Object.keys(reasoning).length > 0) settings.reasoning = reasoning;
    }
    if (isRecord(settings.thinking) && settings.thinking.type === "disabled") {
      delete settings.thinking;
    }
    return settings;
  }

  const providerType =
    inherited?.provider_type ??
    (await getModelProviderType(model).catch(() => undefined));
  return {
    ...inherited,
    ...buildModelSettings(model, {
      provider_type: providerType,
      reasoning_effort: effort,
      enable_reasoner: effort === "none" ? undefined : true,
      max_reasoning_tokens:
        effort !== "none" && isRecord(inherited?.thinking)
          ? inherited.thinking.budget_tokens
          : undefined,
    }),
  };
}

function buildQueryOptions(
  options: AgentCallOptions,
  model: string,
  config: SdkSpawnerConfig,
  callIndex: number,
): Record<string, unknown> {
  const system = [
    SUBAGENT_PREAMBLE,
    options.json && !options.schema ? JSON_PREAMBLE : undefined,
    options.systemPrompt,
  ]
    .filter(Boolean)
    .join("\n\n");
  const explicitAllowedTools =
    options.allowedTools ?? config.allowedTools ?? config.defaultWorkerTools;
  const bundledTools = new Set<string>(Object.keys(TOOL_DEFINITIONS));
  const globalModTools = new Set(
    Array.from(getAvailableModToolsRegistry().entries()).flatMap(
      ([name, tool]) =>
        tool.owner?.scope === "agent"
          ? []
          : [getInternalToolName(name), getInternalToolName(tool.name)],
    ),
  );
  const agentScopedTools = new Set(
    (config.agentScopedToolNames ?? []).map(getInternalToolName),
  );
  const isWorkerResolvable = (name: string): boolean => {
    const internalName = getInternalToolName(name);
    return bundledTools.has(internalName) || globalModTools.has(internalName);
  };
  const unknownTool = explicitAllowedTools?.find(
    (name) => !isWorkerResolvable(name),
  );
  if (unknownTool !== undefined) {
    if (agentScopedTools.has(getInternalToolName(unknownTool))) {
      throw new Error(
        `Workflow worker tool "${unknownTool}" is agent-scoped and is not available to workflow workers.`,
      );
    }
    throw new Error(
      `Unknown workflow worker tool "${unknownTool}": it is neither a bundled tool nor a global mod tool available to workflow workers.`,
    );
  }
  const allowedTools =
    explicitAllowedTools ?? config.parentToolNames?.filter(isWorkerResolvable);
  return {
    model,
    ...(options.schema
      ? { outputFormat: { type: "json_schema", schema: options.schema } }
      : {}),
    parentAgentId: config.parentAgentId,
    isSubagent: true,
    name: options.label ?? `Workflow worker ${callIndex + 1}`,
    system,
    ...(config.permissionMode ? { permissionMode: config.permissionMode } : {}),
    ...(allowedTools !== undefined
      ? {
          allowedTools: [...allowedTools],
          toolset: {
            base: "none",
            include: allowedTools
              .map(getInternalToolName)
              .filter((name) => bundledTools.has(name)),
          },
        }
      : {}),
    skillSources: [],
    ...(options.cwd || config.cwd ? { cwd: options.cwd ?? config.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    disableMemoryGuard: true,
  };
}

export function createSdkSpawner(
  client: SdkClient,
  config: SdkSpawnerConfig,
): SubagentSpawner {
  const activeResumeIds = new Set<string>();
  const locallyCompletedIds = new Set<string>();
  const settlingStops = new Map<string, Promise<void>>();
  const trackStop = (id: string, interrupted: Promise<boolean>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), STOP_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    });
    const settled: Promise<void> = Promise.race([interrupted, timedOut]).then(
      (acknowledged) => {
        clearTimeout(timer);
        if (acknowledged) locallyCompletedIds.add(id);
        if (settlingStops.get(id) === settled) settlingStops.delete(id);
      },
    );
    settlingStops.set(id, settled);
  };
  return async (
    request: SubagentRequest,
    signal: AbortSignal,
    hooks?: SubagentSpawnHooks,
  ): Promise<SubagentOutcome> => {
    const { prompt, options } = request;
    const resumeId = options.conversationId;
    if (
      resumeId !== undefined &&
      !/^(?:conv-|local-conv-)[A-Za-z0-9_-]+$/.test(resumeId)
    ) {
      throw new Error(
        "agent() conversationId must be a conv-... or local-conv-... ID.",
      );
    }
    if (resumeId) await settlingStops.get(resumeId);
    if (resumeId && !config.supportsAgentFreeResume) {
      throw new Error(
        "Workflow worker continuation requires an Agent SDK release with agent-free query() resume support.",
      );
    }
    const persisted = resumeId
      ? await (config.retrieveConversation ?? retrieveWorkerConversation)(
          resumeId,
        )
      : null;
    if (
      persisted &&
      (persisted.agent_id !== null ||
        persisted.parent_agent_id !== config.parentAgentId)
    ) {
      throw new Error(
        "Worker conversation is not agent-free or belongs to another parent agent.",
      );
    }
    if (
      persisted &&
      resumeId &&
      config.verifyPersistedRuns === false &&
      !locallyCompletedIds.has(resumeId) &&
      !activeResumeIds.has(resumeId)
    ) {
      throw new Error(
        "Local worker continuation is only safe within the workflow execution that completed it.",
      );
    }
    if (persisted && resumeId && config.verifyPersistedRuns !== false) {
      const latest = await (config.latestRun ?? latestWorkerRun)(resumeId);
      if (
        !latest ||
        latest.conversation_id !== resumeId ||
        !["completed", "failed", "cancelled"].includes(latest.status ?? "")
      ) {
        throw new Error(
          "Cannot confirm worker's latest run is terminal; reconcile it before continuing.",
        );
      }
    }
    if (
      persisted &&
      (!persisted.model || typeof persisted.model !== "string")
    ) {
      throw new Error(
        "Worker conversation has no persisted model; cannot continue safely.",
      );
    }
    const selectedModel = options.model
      ? (config.resolveModel?.(options.model) ?? null)
      : config.model;
    if (persisted && options.systemPrompt !== undefined) {
      throw new Error(
        "agent() continuation cannot override the worker system prompt.",
      );
    }
    if (persisted && options.model && selectedModel !== persisted.model) {
      throw new Error(
        "agent() continuation model must match the persisted worker model.",
      );
    }
    const model = persisted ? persisted.model : selectedModel;
    if (!model) {
      return {
        value: null,
        failed: true,
        error: `Unknown model "${options.model}". Run \`letta model list\` for valid handles.`,
      };
    }
    assertWorkflowModelAllowed(model, config.allowedModels, options.model);
    const { content: loadedSkills, missingIds: missingSkills } =
      await loadPreloadedSkills(options.skills ?? [], {
        agentId: config.parentAgentId,
        workingDirectory: options.cwd ?? config.cwd,
      });
    if (missingSkills.length) {
      return {
        value: null,
        failed: true,
        error: `Unknown skill(s): ${missingSkills.join(", ")}.`,
      };
    }
    const modelOptions = await buildWorkerModelOptions(options, model, config);
    const budgetSignal = hooks?.budgetSignal;
    if (signal.aborted || budgetSignal?.aborted) {
      return {
        value: null,
        failed: true,
        error: signal.aborted
          ? "Workflow subagent interrupted"
          : String(budgetSignal?.reason),
      };
    }

    if (resumeId && activeResumeIds.has(resumeId)) {
      throw new Error(
        "Worker conversation already has an active workflow turn.",
      );
    }
    if (resumeId) activeResumeIds.add(resumeId);
    let activeId = resumeId;
    const startedAt = Date.now();
    const usage: RunningUsage = { tokens: {} };
    let query: SdkQuery;
    try {
      query = client.query({
        prompt: loadedSkills ? `${loadedSkills}\n\n${prompt}` : prompt,
        options: {
          ...buildQueryOptions(options, model, config, request.callIndex),
          ...modelOptions,
          ...(resumeId ? { conversationId: resumeId } : {}),
        },
      });
    } catch (error) {
      if (activeId) activeResumeIds.delete(activeId);
      throw error;
    }
    if (resumeId && query.conversationId && query.conversationId !== resumeId) {
      query.close();
      activeResumeIds.delete(resumeId);
      throw new Error(
        "SDK resumed an unexpected worker conversation; refusing continuation.",
      );
    }
    let settleStopped!: (turn: DrainedTurn) => void;
    const stopped = new Promise<DrainedTurn>((resolve) => {
      settleStopped = resolve;
    });
    let finished = false;
    let stopReason: string | undefined;
    let interrupted = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const step: StepState = {
      inFlight: false,
      hasNonTerminalTool: false,
      hasUsage: false,
    };
    let stoppedForBudget = false;
    const interrupt = () => {
      step.onStepEnd = undefined;
      if (interrupted) return;
      interrupted = true;
      const acknowledged = query.interrupt().then(
        () => true,
        () => false,
      );
      const stoppedId = activeId ?? query.conversationId;
      if (stoppedId) trackStop(stoppedId, acknowledged);
    };
    const stop = (reason: string) => {
      if (finished || stopReason !== undefined) return;
      stopReason = reason;
      if (step.inFlight) step.onStepEnd = interrupt;
      else interrupt();
      drainTimer = setTimeout(() => {
        interrupt();
        finished = true;
        query.close();
        settleStopped({
          finalText: "",
          success: false,
          error: reason,
          usage: snapshotUsage(usage),
        });
      }, config.stopDrainMs ?? STOP_DRAIN_MS);
    };
    const checkBudget = (startingNewStep = false) => {
      if (
        budgetSignal?.aborted &&
        (startingNewStep || (step.hasNonTerminalTool && !step.inFlight))
      ) {
        stoppedForBudget = true;
        interrupt();
      }
    };
    const budgetAbort = () => checkBudget();
    budgetSignal?.addEventListener("abort", budgetAbort, { once: true });
    const abort = () => stop("Workflow subagent interrupted");
    signal.addEventListener("abort", abort, { once: true });
    const timeoutMs = options.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
    const timeout = setTimeout(
      () => stop(`Workflow subagent timed out after ${timeoutMs}ms`),
      timeoutMs,
    );

    try {
      const turn = await Promise.race([
        drainTurn(
          query,
          usage,
          step,
          stop,
          options.maxToolCalls ?? DEFAULT_MAX_SUBAGENT_TOOL_CALLS,
          (totalTokens, costUsd) => {
            if (!finished) hooks?.onUsage?.(totalTokens, costUsd);
          },
          (id) => {
            if (resumeId && id !== resumeId) {
              stop("SDK resumed an unexpected worker conversation");
            } else if (!finished) {
              if (!activeId) {
                activeId = id;
                activeResumeIds.add(id);
              }
              hooks?.onStarted?.(id);
            }
          },
          model,
          Boolean(options.schema),
          checkBudget,
        ),
        stopped,
      ]).then((drained): DrainedTurn => {
        if (
          stopReason === undefined &&
          (!stoppedForBudget ||
            (drained.success && drained.structuredOutput !== undefined))
        ) {
          return drained;
        }
        return {
          finalText: "",
          success: false,
          error: stopReason ?? String(budgetSignal?.reason),
          usage: drained.usage,
        };
      });
      if (
        !finished &&
        stopReason === undefined &&
        !stoppedForBudget &&
        query.conversationId
      ) {
        locallyCompletedIds.add(query.conversationId);
      }
      if (resumeId && query.conversationId !== resumeId) {
        throw new Error(
          "SDK did not resume the requested worker conversation.",
        );
      }
      const stats = {
        durationMs: Date.now() - startedAt,
        ...turn.usage,
        ...(query.conversationId
          ? { conversationId: query.conversationId }
          : {}),
      };
      if (!turn.success) {
        const outcome = {
          value: null,
          failed: true,
          error: turn.error ?? "subagent turn failed",
          ...stats,
        };
        return outcome;
      }
      if (options.schema) {
        const outcome = {
          value: turn.structuredOutput,
          failed: false,
          ...stats,
        };
        return outcome;
      }
      if (options.json) {
        try {
          const outcome = {
            value: parseJsonReply(turn.finalText),
            failed: false,
            ...stats,
          };
          return outcome;
        } catch {
          const outcome = {
            value: null,
            failed: true,
            error: `Subagent reply was not valid JSON: ${turn.finalText.slice(0, 200)}`,
            ...stats,
          };
          return outcome;
        }
      }
      const outcome = { value: turn.finalText, failed: false, ...stats };
      return outcome;
    } catch (error) {
      const outcome = {
        value: null,
        failed: true,
        error: stopReason ?? String(error),
        ...snapshotUsage(usage),
        ...(query.conversationId || resumeId
          ? { conversationId: query.conversationId ?? resumeId }
          : {}),
      };
      return outcome;
    } finally {
      finished = true;
      clearTimeout(timeout);
      clearTimeout(drainTimer);
      signal.removeEventListener("abort", abort);
      budgetSignal?.removeEventListener("abort", budgetAbort);
      query.close();
      if (activeId) activeResumeIds.delete(activeId);
    }
  };
}
