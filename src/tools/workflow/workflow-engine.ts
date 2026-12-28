import { setTimeout as delay } from "node:timers/promises";
import { isCommandPolicyProtectionActive } from "@/permissions/org-command-policy";
import { isFilePolicyProtectionActive } from "@/permissions/org-file-policy";
import { getRuntimeContext } from "@/runtime-context";
import {
  addWorkflowRunCost,
  runBudgetExceeded,
  runBudgetLimit,
} from "@/usage/run-budget";
import { isRecord } from "@/utils/type-guards";
import { submitWorkflowDecision } from "./decide.ts";
import { formatUsd } from "./format-stats.ts";
import { appendJournalEntry } from "./journal.ts";
import { parseWorkflowMeta, stripMetaExport } from "./meta.ts";
import { observeCall, runScript, scriptTools } from "./script-runtime";
import { runScriptWorker } from "./script-sandbox";
import type {
  AgentCallOptions,
  RunWorkflowOptions,
  SubagentSpawner,
  WorkflowExecutionResult,
  WorkflowMeta,
  WorkflowProgressEvent,
  WorkflowToolInfo,
  WorkflowToolResult,
} from "./types.ts";

export const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_MAX_TOTAL_AGENTS = 1000;
const DEFAULT_MAX_TOTAL_DECISIONS = 1000;
const DEFAULT_MAX_TOTAL_TOOL_CALLS = 1000;

class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(slots: number) {
    this.available = Math.max(1, slots);
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available++;
  }
}

function mcpText(content: unknown[]): string[] {
  return content.flatMap((part) =>
    part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
      ? [(part as { text: string }).text]
      : [],
  );
}

function mcpContentValue(content: unknown[]): unknown {
  const text = mcpText(content);
  if (text.length !== content.length || text.length === 0) return content;
  const joined = text.join("\n");
  try {
    return JSON.parse(joined);
  } catch {
    return joined;
  }
}

function mcpErrorText(result: { content: unknown[] }): string {
  return mcpText(result.content).join("\n").slice(0, 2000) || "MCP tool error";
}

function defaultLabel(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length <= 48 ? oneLine : `${oneLine.slice(0, 45)}...`;
}

export async function executeWorkflow(
  spawner: SubagentSpawner,
  options: RunWorkflowOptions,
): Promise<WorkflowExecutionResult> {
  const meta = parseWorkflowMeta(options.script);
  return executeScript(spawner, options, meta);
}

export async function executeToolScript(
  options: Pick<
    RunWorkflowOptions,
    | "script"
    | "args"
    | "signal"
    | "callTool"
    | "builtinToolNames"
    | "listTools"
    | "onProgress"
    | "env"
    | "maxTotalToolCalls"
    | "maxTotalDecisions"
  > & {
    globals?: Record<string, unknown>;
  },
): Promise<unknown> {
  const run = await executeScript(
    undefined,
    options,
    { name: "code-mode", description: "Combine tools with JavaScript" },
    options.globals,
  );
  return run.result;
}

async function executeScript(
  spawner: SubagentSpawner | undefined,
  options: RunWorkflowOptions,
  meta: WorkflowMeta,
  extraGlobals?: Record<string, unknown>,
): Promise<WorkflowExecutionResult> {
  const budgetController = new AbortController();
  const workerController = new AbortController();
  const workerSignal = workerController.signal;
  const signal = AbortSignal.any([workerSignal, budgetController.signal]);
  const maxCostUsd = options.maxCostUsd;
  const abortRun = Promise.withResolvers<never>();
  void abortRun.promise.catch(() => {});
  let budgetError: Error | undefined;
  let budgetRejectionDelivered = false;
  let workflowBudgetReached = false;
  const abortError = () => budgetError ?? new Error("Workflow aborted.");
  let settled = false;
  const emit = (event: WorkflowProgressEvent) => {
    if (!settled) options.onProgress?.(event);
  };
  const inFlight = new Set<Promise<unknown>>();
  const maxTotalAgents = options.maxTotalAgents ?? DEFAULT_MAX_TOTAL_AGENTS;
  const maxTotalDecisions =
    options.maxTotalDecisions ?? DEFAULT_MAX_TOTAL_DECISIONS;
  const maxTotalToolCalls =
    options.maxTotalToolCalls ?? DEFAULT_MAX_TOTAL_TOOL_CALLS;
  const semaphore = new Semaphore(
    options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
  );

  let currentPhase: string | null = null;
  let callCounter = 0;
  let decisionCounter = 0;
  let toolCallCounter = 0;
  let agentsSpawned = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let costUnavailable = false;

  function stopForBudget(message: string, code: string): void {
    if (budgetError) return;
    budgetError = Object.assign(new Error(message), { code });
    budgetController.abort(budgetError);
    if (!spawner || code !== "budget_exceeded") abortRun.reject(budgetError);
  }

  function chargeCost(deltaUsd: number): void {
    totalCostUsd += deltaUsd;
    addWorkflowRunCost(deltaUsd);
    if (
      !budgetError &&
      maxCostUsd !== undefined &&
      totalCostUsd >= maxCostUsd
    ) {
      workflowBudgetReached = true;
      stopForBudget(
        `Workflow cost budget of ${formatUsd(maxCostUsd)} reached.`,
        "budget_exceeded",
      );
    } else if (runBudgetExceeded()) {
      stopForBudget(
        `Run cost budget of ${formatUsd(runBudgetLimit() ?? 0)} reached.`,
        "budget_exceeded",
      );
    }
  }

  function markCostUnavailable(source: string): void {
    costUnavailable = true;
    if (maxCostUsd !== undefined) {
      stopForBudget(
        `Workflow cost budget cannot be enforced: ${source} reported usage without a cost estimate.`,
        "cost_unavailable",
      );
    }
  }

  function agentCostMeter(label: string) {
    let charged = 0;
    let unavailable = false;
    return (costUsd: number | null | undefined) => {
      if (costUsd === undefined || unavailable) return;
      if (costUsd === null) {
        unavailable = true;
        markCostUnavailable(`agent "${label}"`);
        return;
      }
      if (costUsd > charged) {
        chargeCost(costUsd - charged);
        charged = costUsd;
      }
    };
  }

  const budget = Object.freeze({
    get limit() {
      return maxCostUsd ?? null;
    },
    get spent() {
      return costUnavailable ? null : totalCostUsd;
    },
    get remaining() {
      return maxCostUsd === undefined || costUnavailable
        ? null
        : Math.max(0, maxCostUsd - totalCostUsd);
    },
  });

  const isolated =
    isFilePolicyProtectionActive() ||
    isCommandPolicyProtectionActive() ||
    !!getRuntimeContext()?.workspaceSandbox;
  function trackCall<T>(pending: Promise<T>): Promise<T> {
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending)).catch(() => {});
    if (!spawner || isolated) return pending;
    return observeCall(pending, (error) => {
      if (budgetError && error === budgetError) budgetRejectionDelivered = true;
    });
  }

  function agent(prompt: unknown, callOptions?: unknown) {
    if (!isRecord(prompt) || callOptions !== undefined) {
      return trackCall(callAgent(prompt, callOptions));
    }

    const defaults: AgentCallOptions = { ...prompt };
    let previous: Promise<unknown> | undefined;
    function turn(turnPrompt: string, turnOptions?: AgentCallOptions) {
      const run = () => callAgent(turnPrompt, turnOptions, defaults);
      previous = previous ? previous.then(run, run) : run();
      return trackCall(previous);
    }
    return Object.defineProperty(turn, "conversationId", {
      get: () => defaults.conversationId,
    });
  }

  function decide(
    state: unknown,
    questions: unknown,
    callOptions?: unknown,
  ): Promise<unknown> {
    return trackCall(callDecision(state, questions, callOptions));
  }

  const builtinToolNames = new Set(options.builtinToolNames ?? []);
  const tools = scriptTools(builtinToolNames, (name, args) =>
    trackCall(callTool(name, args)),
  );

  const sleepController = new AbortController();
  const sleepSignal = AbortSignal.any([signal, sleepController.signal]);

  function sleep(ms: number): Promise<void> {
    const pending = delay(ms, undefined, { signal: sleepSignal });
    void pending.catch(() => {});
    return pending;
  }

  async function sh(
    command: string | TemplateStringsArray,
    ...values: unknown[]
  ): Promise<unknown> {
    const cmd =
      typeof command === "string" ? command : String.raw(command, ...values);
    if (builtinToolNames.has("exec_command")) {
      return trackCall(callTool("exec_command", { cmd }));
    }
    if (builtinToolNames.has("Bash")) {
      return trackCall(callTool("Bash", { command: cmd }, true));
    }
    throw new Error("sh() requires exec_command or Bash in the tool scope.");
  }

  let toolInfo: Promise<WorkflowToolInfo[]> | undefined;
  function loadToolInfo(): Promise<WorkflowToolInfo[]> {
    if (!options.listTools) return Promise.resolve([]);
    toolInfo ??= options.listTools().catch((error: unknown) => {
      toolInfo = undefined;
      throw error;
    });
    return toolInfo;
  }

  async function listTools(): Promise<
    Array<{ name: string; description: string }>
  > {
    return (await loadToolInfo()).map(({ name, description }) => ({
      name,
      description,
    }));
  }

  async function describeTool(
    name: unknown,
  ): Promise<WorkflowToolInfo | undefined> {
    if (typeof name !== "string" || !name) {
      throw new Error("describeTool() requires a tool name string.");
    }
    return (await loadToolInfo()).find((tool) => tool.name === name);
  }

  async function callTool(
    toolName: string,
    args?: unknown,
    allowNonZeroExit = false,
  ): Promise<unknown> {
    const call = options.callTool;
    if (!call) {
      throw new Error("tools are unavailable: no invoking tool scope.");
    }
    if (
      args !== undefined &&
      (!args || typeof args !== "object" || Array.isArray(args))
    ) {
      throw new Error(`tools.${toolName}() arguments must be an object.`);
    }
    if (signal.aborted) throw abortError();
    if (toolCallCounter >= maxTotalToolCalls) {
      throw new Error(
        `Lifetime tool call cap of ${maxTotalToolCalls} reached.`,
      );
    }
    toolCallCounter++;
    const startedAt = Date.now();
    const journal = (isError: boolean, error?: string) => {
      if (!options.journalPath) return;
      appendJournalEntry(options.journalPath, {
        kind: "tool_call",
        toolName,
        isError,
        durationMs: Date.now() - startedAt,
        ...(error ? { error } : {}),
      });
    };
    let result: WorkflowToolResult;
    try {
      result = await call(toolName, (args ?? {}) as Record<string, unknown>);
    } catch (error) {
      journal(true, error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (result.isError) {
      const message = mcpErrorText(result);
      journal(true, message);
      const shellExited =
        allowNonZeroExit &&
        /^(?:Note: working directory [^\n]* instead\.\n)?Exit code: [1-9]\d*(?:\n|$)/.test(
          message,
        );
      if (!shellExited || signal.aborted) {
        throw new Error(`${toolName} failed: ${message}`);
      }
    } else {
      journal(false);
    }
    if (builtinToolNames.has(toolName))
      return mcpText(result.content).join("\n");
    return result.structuredContent ?? mcpContentValue(result.content);
  }

  async function callDecision(
    state: unknown,
    questions: unknown,
    callOptions?: unknown,
  ): Promise<unknown> {
    if (signal.aborted) throw abortError();
    if (decisionCounter >= maxTotalDecisions) {
      throw new Error(`Lifetime decision cap of ${maxTotalDecisions} reached.`);
    }
    if (
      callOptions !== undefined &&
      (!callOptions ||
        typeof callOptions !== "object" ||
        Array.isArray(callOptions))
    ) {
      throw new Error("decide() options must be an object.");
    }
    decisionCounter++;
    await semaphore.acquire();
    try {
      if (signal.aborted) throw abortError();
      const decision = await submitWorkflowDecision(
        {
          ...(callOptions as Record<string, unknown> | undefined),
          state,
          questions,
        },
        signal,
        (result) => {
          totalTokens += result.totalTokens;
          if (typeof result.cost === "number" && Number.isFinite(result.cost)) {
            chargeCost(result.cost);
          } else {
            markCostUnavailable("decide()");
          }
          emit({ kind: "decision_usage", totalTokens: result.totalTokens });
          if (options.journalPath) {
            appendJournalEntry(options.journalPath, {
              kind: "decision",
              ...result,
            });
          }
        },
      );
      if (signal.aborted) throw abortError();
      return decision;
    } catch (error) {
      throw budgetError ?? error;
    } finally {
      semaphore.release();
    }
  }

  async function callAgent(
    prompt: unknown,
    callOptions?: unknown,
    defaults?: AgentCallOptions,
  ): Promise<unknown> {
    if (signal.aborted) throw abortError();
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("agent() requires a non-empty prompt string.");
    }
    if (callCounter >= maxTotalAgents) {
      throw new Error(`Lifetime agent cap of ${maxTotalAgents} reached.`);
    }
    if (callOptions !== undefined && !isRecord(callOptions)) {
      throw new Error("agent() options must be an object.");
    }
    const opts: AgentCallOptions = { ...defaults, ...callOptions };
    if (
      opts.conversationId !== undefined &&
      (typeof opts.conversationId !== "string" ||
        !/^(?:conv-|local-conv-)[A-Za-z0-9_-]+$/.test(opts.conversationId))
    ) {
      throw new Error(
        "agent() conversationId must be a conv-... or local-conv-... ID.",
      );
    }
    if (
      opts.skills !== undefined &&
      (!Array.isArray(opts.skills) ||
        !opts.skills.every((id) => typeof id === "string" && id.trim()))
    ) {
      throw new Error("agent() skills must be an array of skill names.");
    }
    const callIndex = callCounter++;
    const label = opts.label ?? defaultLabel(prompt);
    const phase = opts.phase ?? currentPhase;

    emit({ kind: "agent", callIndex, label, phase, status: "queued" });
    const meterCost = agentCostMeter(label);
    await semaphore.acquire();
    try {
      if (signal.aborted) throw abortError();
      emit({ kind: "agent", callIndex, label, phase, status: "running" });
      agentsSpawned++;
      if (!spawner)
        throw new Error("Subagents are unavailable in tool scripts.");
      const outcome = await spawner(
        { prompt, options: opts, callIndex },
        workerSignal,
        {
          budgetSignal: budgetController.signal,
          onStarted: (conversationId) => {
            if (options.journalPath) {
              appendJournalEntry(options.journalPath, {
                kind: "agent_started",
                callIndex,
                conversationId,
              });
            }
          },
          onUsage: (totalTokens, costUsd) => {
            meterCost(costUsd);
            emit({
              kind: "agent",
              callIndex,
              label,
              phase,
              status: "running",
              totalTokens,
            });
          },
        },
      );
      if (defaults && outcome.conversationId) {
        defaults.conversationId = outcome.conversationId;
        delete defaults.systemPrompt;
      }
      totalTokens += outcome.totalTokens ?? 0;
      meterCost(outcome.costUsd);
      if (options.journalPath) {
        appendJournalEntry(options.journalPath, {
          callIndex,
          label,
          prompt,
          ...(opts.conversationId
            ? { resumedConversationId: opts.conversationId }
            : {}),
          outcome,
        });
      }
      emit({
        kind: "agent",
        callIndex,
        label,
        phase,
        status: outcome.failed ? "error" : "done",
        detail: outcome.error,
        durationMs: outcome.durationMs,
        totalTokens: outcome.totalTokens,
      });
      if (signal.aborted) throw abortError();
      if (outcome.failed) {
        const worker = outcome.conversationId
          ? ` (${outcome.conversationId})`
          : "";
        throw Object.assign(
          new Error(
            `Workflow agent "${label}"${worker} failed: ${outcome.error ?? "unknown error"}`,
          ),
          { callIndex, conversationId: outcome.conversationId },
        );
      }
      return outcome.value;
    } finally {
      semaphore.release();
    }
  }

  function phase(title: unknown): void {
    if (typeof title !== "string" || !title) {
      throw new Error("phase() requires a title string.");
    }
    currentPhase = title;
    emit({ kind: "phase", title });
  }

  const input = {
    script: spawner ? stripMetaExport(options.script) : options.script,
    filename: `${meta.name}.workflow.js`,
    workflow: !!spawner,
    args: options.args,
    env: options.env,
    builtinToolNames: [...builtinToolNames],
  };
  const bindings = {
    tools,
    listTools,
    describeTool,
    decide,
    sleep,
    ...(builtinToolNames.has("Bash") || builtinToolNames.has("exec_command")
      ? { sh }
      : {}),
    ...(spawner ? { agent, phase, budget } : {}),
    log: (message: string) => emit({ kind: "log", message }),
    ...extraGlobals,
  };

  const abortFromCaller = () => {
    const reason: unknown = options.signal?.reason;
    if (isRecord(reason) && reason.code === "budget_exceeded") {
      stopForBudget(
        typeof reason.message === "string"
          ? reason.message
          : "Run budget exceeded.",
        reason.code,
      );
    } else {
      workerController.abort(reason);
      abortRun.reject(new Error("Workflow aborted."));
    }
  };
  if (options.signal?.aborted) abortFromCaller();
  else
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });

  const drain = async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  const runCost = () => (costUnavailable ? null : totalCostUsd);
  try {
    if (workerSignal.aborted) throw abortError();
    const pending = isolated
      ? runScriptWorker(input, bindings, sleepController.signal, {
          getBudgetError: () => budgetError,
          onBudgetObserved: () => {
            budgetRejectionDelivered = true;
          },
        })
      : runScript(input, bindings);
    const result = await Promise.race([pending, abortRun.promise]);
    const recovered = budgetRejectionDelivered;
    await drain();
    if (budgetError && !recovered) throw budgetError;
    return {
      meta,
      result,
      agentsSpawned,
      totalTokens,
      totalCostUsd: runCost(),
    };
  } catch (error) {
    sleepController.abort();
    await drain();
    if (
      budgetError &&
      error === budgetError &&
      workflowBudgetReached &&
      maxCostUsd !== undefined &&
      !costUnavailable
    ) {
      budgetError.message = `${budgetError.message} ${formatUsd(totalCostUsd)} spent of ${formatUsd(maxCostUsd)}.${
        options.journalPath
          ? ` Completed calls are in ${options.journalPath}.`
          : ""
      }`;
    }
    throw error;
  } finally {
    sleepController.abort();
    settled = true;
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}
