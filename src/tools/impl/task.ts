import { getConversationId, getCurrentAgentId } from "@/agent/context";
import {
  clearSubagentAbortHook,
  completeSubagent,
  generateSubagentId,
  getSnapshot as getSubagentSnapshot,
  getSubagentToolCount,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state.js";
import {
  clearSubagentConfigCache,
  discoverSubagents,
  getAllSubagentConfigs,
  type SubagentConfig,
  type SubagentMemoryScope,
} from "@/agent/subagents";
import {
  waitForBackgroundSubagentAgentId,
  waitForBackgroundSubagentLink,
} from "@/agent/subagents/background-link";
import { resolveEffectiveAgentId } from "@/agent/subagents/ephemeral-subagent";
import { forkParentConversation } from "@/agent/subagents/fork-conversation";
import {
  type OpenSubagentStatusWriter,
  SubagentLifecycle,
  subagentTerminalSummary,
} from "@/agent/subagents/lifecycle";
import { spawnSubagent } from "@/agent/subagents/manager";
import { formatSubagentError } from "@/agent/subagents/subagent-refusal";
import { getBackend } from "@/backend";
import type { AgentSandboxOptions } from "@/backend/api/environments";
import { runSubagentStopHooks } from "@/hooks";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserAttribution,
} from "@/runtime-context";
import type {
  SubagentLaunchArgs,
  SubagentLaunchResult,
} from "@/types/subagent-protocol";
import { getErrorMessage } from "@/utils/error";
import { addToMessageQueue } from "@/utils/message-queue-bridge.js";
import {
  formatTaskNotification,
  resolveNotificationScope,
  subagentResultReminder,
  taskNotificationMessage,
} from "@/utils/task-notifications.js";
import {
  DispatchTimeout,
  readDispatchPartialOutput,
  runWithDispatchTimeout,
} from "./dispatch-timeout";
import {
  classifyExternalCodingAgentStartupError,
  createExternalCodingAgentConfig,
  resolveExternalCodingAgentMcpReminder,
  runExternalCodingAgent,
  validateExternalCodingAgentMcpOptions,
} from "./external-coding-agent";
import { prepareExternalWorkerPrompt } from "./external-fork-context";
import { validateForkPrompt } from "./fork-prompt";
import { copyGitHubPullRequestTags } from "./github-pull-request-tracker.js";
import {
  appendToOutputFile,
  assertBackgroundTaskCapacity,
  type BackgroundTask,
  backgroundTasks,
  createBackgroundOutputFile,
  getNextTaskId,
  reserveRemoteBackgroundTask,
  scheduleBackgroundTaskCleanup,
} from "./process_manager.js";
import { launchRemoteExternalCodingAgent } from "./remote-external-coding-agent";
import { resolveLaunchComputer } from "./subagent-computer";
import { createLaunchSubagentPersistence } from "./subagent-persistence";
import { buildBackgroundTaskAbortHook } from "./task-abort-hook.js";
import {
  applySubagentPreset,
  listSubagentTypes,
  preparedConversationConfig,
  resolveTaskAgentSelection,
  resolveTaskLaunchPath,
  shouldForkTaskContext,
} from "./task-agent-selection";
import { parseTaskCloudOptions } from "./task-cloud-options";
import { recordTaskSummary, resolveTaskInput } from "./task-summary";
import {
  buildTaskResultHeader,
  closeTaskProgressLog,
  externalWorkerProgressListeners,
  openTaskProgressLog,
  serveTaskEvents,
  taskEventsFileFor,
  writeTaskTranscriptResult,
  writeTaskTranscriptStart,
} from "./task-transcript";
import { clampToolReturnText } from "./tool-return-clamp";

interface TaskArgs extends Partial<SubagentLaunchArgs> {
  command?: "run" | "refresh";
  cloud?: unknown;
  toolCallId?: string;
  signal?: AbortSignal;
  parentScope?: { agentId: string; conversationId: string };
  notifyCaller?: boolean;
}

export {
  waitForBackgroundSubagentAgentId,
  waitForBackgroundSubagentConversationId,
  waitForBackgroundSubagentLink,
} from "@/agent/subagents/background-link";

export interface SpawnBackgroundSubagentTaskArgs {
  openPersistence?: (subagentId: string) => OpenSubagentStatusWriter;
  taskId?: string;
  subagentType: string;
  config?: SubagentConfig;
  displayType?: string;
  prompt: string;
  description: string;
  model?: string;
  systemPromptOverride?: string;
  toolCallId?: string;
  existingAgentId?: string;
  existingConversationId?: string;
  clientMessageId?: string;
  maxTurns?: number;
  timeoutMs?: number;
  forkedContext?: boolean;
  parentScope?: { agentId: string; conversationId: string };
  actingUserId?: string | null;
  transcriptPath?: string;
  memoryScope?: SubagentMemoryScope;
  environment?: string;
  remoteFollower?: boolean;
  cloudOptions?: AgentSandboxOptions;
  silentCompletion?: boolean;
  emitCompletionNotification?: boolean;
  claimsParentRuntime?: boolean;
  publishResult?: boolean;
  completionSummary?:
    | string
    | ((result: {
        success: boolean;
        error?: string;
      }) => string | Promise<string>);
  onComplete?: (result: {
    success: boolean;
    error?: string;
    agentId?: string;
    conversationId?: string;
    model?: string;
    stepCount?: number;
    durationMs?: number;
    report?: string;
  }) => void | Promise<void>;
  deps?: Partial<SpawnBackgroundSubagentTaskDeps>;
}

export interface SpawnBackgroundSubagentTaskResult {
  taskId: string;
  outputFile: string;
  subagentId: string;
}

interface SpawnBackgroundSubagentTaskDeps {
  spawnSubagentImpl: typeof spawnSubagent;
  copyGitHubPullRequestTagsImpl: typeof copyGitHubPullRequestTags;
  addToMessageQueueImpl: typeof addToMessageQueue;
  formatTaskNotificationImpl: typeof formatTaskNotification;
  runSubagentStopHooksImpl: typeof runSubagentStopHooks;
  generateSubagentIdImpl: typeof generateSubagentId;
  registerSubagentImpl: typeof registerSubagent;
  completeSubagentImpl: typeof completeSubagent;
  getSubagentSnapshotImpl: typeof getSubagentSnapshot;
}

async function resolveCompletionSummary(
  defaultSummary: string,
  completionSummary:
    | SpawnBackgroundSubagentTaskArgs["completionSummary"]
    | undefined,
  result: { success: boolean; error?: string },
): Promise<string> {
  if (!completionSummary) return defaultSummary;

  const resolved =
    typeof completionSummary === "function"
      ? await completionSummary(result)
      : completionSummary;

  const trimmed = resolved.trim();
  return trimmed.length > 0 ? trimmed : defaultSummary;
}

export function spawnBackgroundSubagentTask(
  args: SpawnBackgroundSubagentTaskArgs,
): SpawnBackgroundSubagentTaskResult {
  const remote = args.remoteFollower === true || Boolean(args.environment);
  assertBackgroundTaskCapacity(remote);

  const {
    subagentType,
    displayType,
    prompt,
    description,
    model,
    systemPromptOverride,
    toolCallId,
    existingAgentId,
    existingConversationId,
    maxTurns,
    forkedContext,
    parentScope,
    actingUserId: explicitActingUserId,
    silentCompletion: requestedSilentCompletion,
    emitCompletionNotification,
    publishResult,
    claimsParentRuntime,
    completionSummary,
    onComplete,
    transcriptPath,
    memoryScope,
    environment,
    deps,
  } = args;
  const silentCompletion = requestedSilentCompletion;
  const shouldEmitCompletionNotification =
    emitCompletionNotification ?? !silentCompletion;

  const resolvedParentScope = resolveNotificationScope(parentScope);
  const actingUserId =
    explicitActingUserId === undefined
      ? getRuntimeActingUserAttribution()
      : explicitActingUserId;

  const spawnSubagentFn = deps?.spawnSubagentImpl ?? spawnSubagent;
  const copyGitHubPullRequestTagsFn =
    deps?.copyGitHubPullRequestTagsImpl ?? copyGitHubPullRequestTags;
  const addToMessageQueueFn = deps?.addToMessageQueueImpl ?? addToMessageQueue;
  const formatTaskNotificationFn =
    deps?.formatTaskNotificationImpl ?? formatTaskNotification;
  const runSubagentStopHooksFn =
    deps?.runSubagentStopHooksImpl ?? runSubagentStopHooks;
  const generateSubagentIdFn =
    deps?.generateSubagentIdImpl ?? generateSubagentId;
  const registerSubagentFn = deps?.registerSubagentImpl ?? registerSubagent;
  const completeSubagentFn = deps?.completeSubagentImpl ?? completeSubagent;
  const getSubagentSnapshotFn =
    deps?.getSubagentSnapshotImpl ?? getSubagentSnapshot;

  const subagentId = generateSubagentIdFn();
  registerSubagentFn(
    subagentId,
    displayType ?? subagentType,
    description,
    toolCallId,
    true,
    silentCompletion,
    resolvedParentScope,
    prompt,
    claimsParentRuntime,
  );

  const taskId = args.taskId ?? getNextTaskId();
  const outputFile = createBackgroundOutputFile(taskId);
  const abortController = new AbortController();

  const bgTask: BackgroundTask = {
    description,
    subagentType,
    displayType,
    subagentId,
    status: "running",
    startTime: new Date(),
    outputFile,
    abortController,
    remote,
    remoteFollower: args.remoteFollower,
    runtimeScope: resolvedParentScope,
    actingUserId,
  };
  const lifecycle = new SubagentLifecycle({
    taskId,
    description,
    outputFile,
    openStatusWriter: args.openPersistence?.(subagentId),
    onActive: () => updateSubagent(subagentId, { hasModelOutput: true }),
    format: formatTaskNotificationFn,
    deliver: shouldEmitCompletionNotification
      ? (notification) =>
          addToMessageQueueFn({
            kind: "task_notification",
            ...taskNotificationMessage(notification),
            agentId: resolvedParentScope?.agentId,
            conversationId: resolvedParentScope?.conversationId,
            actingUserId: bgTask.actingUserId,
            clientMessageIds: resolvedParentScope?.clientMessageIds,
          })
      : undefined,
  });
  bgTask.lifecycle = lifecycle;
  backgroundTasks.set(taskId, bgTask);
  registerSubagentAbortHook(
    subagentId,
    buildBackgroundTaskAbortHook(taskId, abortController),
  );
  writeTaskTranscriptStart(outputFile, description, subagentType);
  openTaskProgressLog(subagentId, outputFile, resolvedParentScope?.agentId, {
    onModelOutput: () => lifecycle.handle({ type: "model_output" }),
  });
  if (publishResult) serveTaskEvents(subagentId);
  const parentAgentIdForSpawn = resolvedParentScope?.agentId;
  const run = (onSpawn?: () => void) =>
    spawnSubagentFn(
      subagentType,
      prompt,
      model,
      subagentId,
      abortController.signal,
      existingAgentId,
      existingConversationId,
      maxTurns,
      forkedContext,
      parentAgentIdForSpawn,
      transcriptPath,
      resolvedParentScope?.conversationId,
      memoryScope,
      systemPromptOverride,
      environment,
      actingUserId,
      args.config,
      args.clientMessageId,
      args.cloudOptions,
      onSpawn,
    );
  const subagentExecution =
    args.timeoutMs === undefined
      ? run()
      : runWithDispatchTimeout(
          args.timeoutMs,
          abortController,
          subagentId,
          run,
        );
  const settleBackgroundTask = async (outcome: {
    timedOut?: boolean;
    partialOutput?: string;
    success: boolean;
    error?: string;
    agentId?: string;
    conversationId?: string;
    model?: string;
    stepCount?: number;
    durationMs?: number;
    report?: string;
    totalTokens?: number;
    persistedState?: { agentId?: string; conversationId?: string };
    header: string;
  }) => {
    if (bgTask.status !== "running") return;
    const terminal = lifecycle.settle({
      success: outcome.success,
      report: outcome.report ?? "",
      error: outcome.error,
      timedOut: outcome.timedOut,
      stopped: abortController.signal.aborted,
    });
    const status = terminal.status === "stopped" ? "failed" : terminal.status;
    bgTask.status = status;
    if (outcome.error) {
      bgTask.error = outcome.error;
    }

    scheduleBackgroundTaskCleanup(taskId);
    clearSubagentAbortHook(subagentId);

    completeSubagentFn(
      subagentId,
      {
        success: outcome.success,
        error: outcome.error,
        ...(outcome.totalTokens !== undefined
          ? { totalTokens: outcome.totalTokens }
          : {}),
        ...(publishResult ? { published: true } : {}),
        ...(publishResult && outcome.success
          ? {
              result: clampToolReturnText(
                lifecycle.assembledReport(),
                `${taskId}-result`,
              ),
            }
          : {}),
      },
      outcome.persistedState,
      outcome.report,
    );

    try {
      await onComplete?.({
        success: outcome.success,
        error: outcome.error,
        agentId: outcome.agentId,
        conversationId: outcome.conversationId,
        model: outcome.model,
        stepCount: outcome.stepCount,
        durationMs: outcome.durationMs,
        report: outcome.report,
      });
    } catch (callbackError) {
      const callbackMessage =
        callbackError instanceof Error
          ? callbackError.message
          : String(callbackError);
      appendToOutputFile(outputFile, `[onComplete error] ${callbackMessage}\n`);
    }

    if (shouldEmitCompletionNotification) {
      const subagentSnapshot = getSubagentSnapshotFn();
      const subagentEntry = subagentSnapshot.agents.find(
        (agent) => agent.id === subagentId,
      );
      const durationMs = Math.max(0, Date.now() - bgTask.startTime.getTime());
      const defaultSummary = subagentTerminalSummary(
        description,
        terminal.status,
        displayType === "Dispatch" ? "Dispatch" : "Agent",
      );
      const summary = await resolveCompletionSummary(
        defaultSummary,
        completionSummary,
        { success: outcome.success, error: outcome.error },
      );

      lifecycle.deliverTerminal({
        summary,
        header: outcome.header,
        error:
          outcome.success || (terminal.status === "timed_out" && !outcome.error)
            ? undefined
            : formatSubagentError(
                outcome.error || "Subagent execution failed",
              ) +
              (outcome.partialOutput
                ? `\n\nPartial output:\n${outcome.partialOutput}`
                : ""),
        usage: {
          ...(outcome.totalTokens !== undefined
            ? { totalTokens: outcome.totalTokens }
            : {}),
          toolUses:
            subagentEntry === undefined
              ? undefined
              : getSubagentToolCount(subagentEntry),
          durationMs,
        },
      });
    }

    runSubagentStopHooksFn(
      subagentType,
      subagentId,
      outcome.success,
      outcome.error,
      outcome.agentId,
      outcome.conversationId,
    ).catch(() => {});
  };

  const taskLifecycle = subagentExecution
    .then(async (result) => {
      closeTaskProgressLog(subagentId);
      await copyGitHubPullRequestTagsFn(
        result.conversationId,
        resolvedParentScope?.conversationId,
      );

      const header = buildTaskResultHeader(
        subagentType,
        subagentId,
        result,
        result.success ? "success" : "error",
      );
      writeTaskTranscriptResult(outputFile, result, header);

      await settleBackgroundTask({
        success: result.success,
        error: result.error,
        agentId: result.agentId,
        conversationId: result.conversationId,
        model: result.model,
        stepCount: result.stepCount,
        durationMs: result.durationMs,
        report: result.report,
        totalTokens: result.totalTokens,
        persistedState: args.openPersistence
          ? {
              agentId: result.agentId || existingAgentId,
              conversationId: result.conversationId || existingConversationId,
            }
          : undefined,
        header,
      });
    })
    .catch(async (error) => {
      closeTaskProgressLog(subagentId);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const timedOut = error instanceof DispatchTimeout;
      const partialOutput = timedOut
        ? await readDispatchPartialOutput(outputFile)
        : "";
      appendToOutputFile(
        outputFile,
        `[error] ${errorMessage}\n\n[Task ${timedOut ? "timed out" : "failed"}]\n`,
      );
      await settleBackgroundTask({
        success: false,
        error: errorMessage,
        timedOut,
        agentId: existingAgentId,
        conversationId: existingConversationId,
        partialOutput,
        header: buildTaskResultHeader(
          subagentType,
          subagentId,
          {
            agentId: existingAgentId ?? "",
            conversationId: existingConversationId,
          },
          "error",
        ),
      });
    });

  const swallow = () => undefined;
  bgTask.completion = taskLifecycle.then(swallow, swallow);
  return { taskId, outputFile, subagentId };
}

export async function launchSubagent(
  args: TaskArgs,
  cloudSkillRepositories?: string[],
  toolCall?: { dispatchTimeoutMs?: number; legacyArgs?: TaskArgs },
): Promise<SubagentLaunchResult> {
  const isDispatch = toolCall?.dispatchTimeoutMs !== undefined;
  const originalArgs = toolCall?.legacyArgs ?? args;
  const prepared =
    args.subagent_type === "custom" &&
    Boolean(args.agent_id || args.conversation_id);
  if (!prepared) args = applySubagentPreset(args);
  const resolvedSelection = resolveTaskAgentSelection(args, isDispatch);
  if ("error" in resolvedSelection)
    return { success: false, error: resolvedSelection.error };
  const { selection } = resolvedSelection;
  const { model, reasoning_effort, toolCallId, signal } = args;
  if (reasoning_effort !== undefined) {
    const harness = selection.kind === "external" ? selection.type : undefined;
    if (harness !== "codex" && harness !== "claude-code") {
      return {
        success: false,
        error: "reasoning_effort is only supported for Codex and Claude Code.",
      };
    }
    const levels = ["low", "medium", "high", "xhigh"];
    if (harness === "claude-code") levels.push("max");
    if (!levels.includes(reasoning_effort)) {
      return {
        success: false,
        error: `reasoning_effort for ${harness} must be one of: ${levels.join(", ")}.`,
      };
    }
  }
  if (
    args.client_message_id !== undefined &&
    (typeof args.client_message_id !== "string" ||
      !args.client_message_id.trim())
  )
    return {
      success: false,
      error: "client_message_id must be a non-empty string",
    };
  const resolvedParentScope = resolveNotificationScope(args.parentScope);
  signal?.throwIfAborted();

  const isDeployingExisting = Boolean(args.agent_id || args.conversation_id);
  const configName =
    selection.kind === "external" ? selection.type : selection.subagentType;
  const requestedType = args.subagent_type
    ? `subagent_type "${configName}"`
    : configName;
  if (args.fork_context && isDeployingExisting) {
    return {
      success: false,
      error: "fork_context cannot be combined with agent_id or conversation_id",
    };
  }
  const externalCodingAgentType =
    selection.kind === "external" ? selection.type : null;
  const isExternalCodingAgent = externalCodingAgentType !== null;
  if (isExternalCodingAgent && isDeployingExisting) {
    return {
      success: false,
      error: `${requestedType} does not accept agent_id or conversation_id at launch; use SendAgentMessage with the synthetic agent ID for follow-up work`,
    };
  }
  if (args.mcp && !isExternalCodingAgent) {
    return {
      success: false,
      error: "mcp is only supported for claude-code and codex subagents",
    };
  }
  const mcpValidationError = validateExternalCodingAgentMcpOptions(args.mcp);
  if (mcpValidationError) return { success: false, error: mcpValidationError };

  const allConfigs =
    prepared || isExternalCodingAgent
      ? {}
      : await getAllSubagentConfigs(getCurrentWorkingDirectory());
  const config: SubagentConfig | undefined = isExternalCodingAgent
    ? createExternalCodingAgentConfig(
        externalCodingAgentType,
        shouldForkTaskContext(args),
      )
    : prepared
      ? preparedConversationConfig()
      : allConfigs[configName];
  if (!config) {
    return {
      success: false,
      error: `Invalid subagent_type "${configName}". Available subagent types: ${listSubagentTypes(Object.keys(allConfigs))}. Omit subagent_type for the default agent.`,
    };
  }
  const input = resolveTaskInput(
    args,
    isDispatch ? Boolean(config.fork) : shouldForkTaskContext(args),
  );
  if ("error" in input) return { success: false, error: input.error };
  const { description, prompt: inputPrompt } = input;
  const promptError = validateForkPrompt(inputPrompt, Boolean(config.fork));
  if (promptError) return { success: false, error: promptError };
  if (
    prepared &&
    (!args.conversation_id ||
      args.conversation_id === "default" ||
      args.model !== undefined)
  ) {
    return {
      success: false,
      error:
        "custom requires a prepared conversation_id; configure its model before launching.",
    };
  }
  if (
    args.max_turns !== undefined &&
    (!Number.isSafeInteger(args.max_turns) || args.max_turns <= 0)
  ) {
    return { success: false, error: "max_turns must be a positive integer" };
  }
  const resolvedComputer = resolveLaunchComputer({
    requested: isDispatch ? "local" : args.computer,
    externalHarness: isExternalCodingAgent,
    subagentType: configName,
    config,
  });
  if (isDispatch && (resolvedComputer.computer || resolvedComputer.error)) {
    return {
      success: false,
      error: "Dispatch requires local subagent launches to be allowed.",
    };
  }
  if (resolvedComputer.error) {
    return { success: false, error: resolvedComputer.error };
  }

  const usesDispatchPath =
    isDispatch ||
    (toolCall?.legacyArgs !== undefined &&
      resolveTaskLaunchPath(originalArgs, resolvedComputer.computer) ===
        "dispatch");
  const cloud = parseTaskCloudOptions(resolvedComputer.computer, args.cloud);
  if ("error" in cloud) return { success: false, error: cloud.error };
  const openPersistence = args.notifyCaller
    ? undefined
    : createLaunchSubagentPersistence(
        resolvedParentScope,
        args,
        description,
        inputPrompt,
        externalCodingAgentType ?? "letta",
        Boolean(config.fork),
        resolvedComputer.computer,
        cloud.options,
      );
  let effectiveAgentId = args.agent_id;
  let effectiveConversationId = args.conversation_id;
  const callerNotification = args.notifyCaller
    ? {
        emitCompletionNotification: false,
        publishResult: true,
        claimsParentRuntime: false,
      }
    : {};
  if (isExternalCodingAgent) {
    const parentAgentId = resolveEffectiveAgentId(
      resolvedParentScope?.agentId ?? getCurrentAgentId(),
    );
    if (!parentAgentId) {
      return {
        success: false,
        error: `${configName} requires a parent agent identity`,
      };
    }
    if (resolvedComputer.computer) {
      let release: () => void;
      try {
        release = reserveRemoteBackgroundTask();
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
      try {
        return await launchRemoteExternalCodingAgent(
          {
            type: externalCodingAgentType,
            computer: resolvedComputer.computer,
            prompt: inputPrompt,
            forkContext: shouldForkTaskContext(args),
            description,
            model,
            reasoningEffort: reasoning_effort,
            mcp: args.mcp,
            cloudOptions: cloud.options,
            toolCallId,
            parentScope: {
              conversationId: getConversationId() ?? "default",
              ...resolvedParentScope,
              agentId: parentAgentId,
            },
            signal,
          },
          {
            spawn: (task) => {
              release();
              return spawnBackgroundSubagentTask({
                ...task,
                remoteFollower: true,
                openPersistence,
              });
            },
          },
        );
      } finally {
        release();
      }
    }
    const worker = await prepareExternalWorkerPrompt({
      prompt: inputPrompt,
      forkContext: shouldForkTaskContext(args),
      parentAgentId,
      parentConversationId: resolvedParentScope?.conversationId,
      signal,
    });
    if ("error" in worker) return { success: false, error: worker.error };
    let mcpReminder: string | undefined;
    try {
      mcpReminder = await resolveExternalCodingAgentMcpReminder(
        parentAgentId,
        args.mcp,
      );
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const { taskId, outputFile, subagentId } = spawnBackgroundSubagentTask({
      subagentType: configName,
      config,
      openPersistence,
      prompt: worker.prompt,
      description,
      model,
      toolCallId,
      parentScope: resolvedParentScope,
      ...callerNotification,
      deps: {
        spawnSubagentImpl: async (
          _type,
          prompt,
          model,
          workerSubagentId,
          childSignal,
        ) =>
          runExternalCodingAgent({
            type: externalCodingAgentType,
            taskId: [...backgroundTasks].find(
              ([, task]) => task.subagentId === workerSubagentId,
            )?.[0],
            prompt,
            description,
            model,
            reasoningEffort: reasoning_effort,
            parentAgentId,
            parentConversationId: resolvedParentScope?.conversationId,
            actingUserId: resolvedParentScope?.actingUserId,
            cwd: getCurrentWorkingDirectory(),
            cloudSkillRepositories,
            mcpReminder,
            signal: childSignal,
            lifecycle: [...backgroundTasks.values()].find(
              (task) => task.subagentId === workerSubagentId,
            )?.lifecycle,
            onStarted: (agentId) =>
              updateSubagent(subagentId, { agentId, status: "running" }),
            ...externalWorkerProgressListeners(workerSubagentId),
          }),
      },
    });
    let agentId: string | null = null;
    const abortStartup = () =>
      backgroundTasks.get(taskId)?.abortController?.abort(signal?.reason);
    signal?.addEventListener("abort", abortStartup, { once: true });
    try {
      if (signal?.aborted) abortStartup();
      agentId = await waitForBackgroundSubagentAgentId(
        subagentId,
        null,
        signal,
      );
      signal?.throwIfAborted();
    } finally {
      signal?.removeEventListener("abort", abortStartup);
    }
    const failed = getSubagentSnapshot().agents.find(
      (a) => a.id === subagentId && a.status === "error",
    );
    if (args.notifyCaller && !agentId && failed) {
      const error = failed.error ?? `${configName} failed to start`;
      const code = classifyExternalCodingAgentStartupError(error);
      return { success: false, error, ...(code ? { error_code: code } : {}) };
    }
    return {
      success: true,
      task_id: taskId,
      output_file: outputFile,
      agent_id: agentId,
      conversation_id: null,
    };
  }

  if (prepared && effectiveConversationId) {
    if (effectiveConversationId === resolvedParentScope?.conversationId) {
      return {
        success: false,
        error: "A subagent cannot run in its parent conversation",
      };
    }
    const child = await getBackend().retrieveConversation(
      effectiveConversationId,
      { signal },
    );
    if (args.agent_id && child.agent_id !== args.agent_id) {
      return {
        success: false,
        error: "agent_id does not own the child conversation",
      };
    }
    effectiveAgentId = child.agent_id ?? undefined;
  }

  if (config.fork && (args.agent_id || args.conversation_id)) {
    return {
      success: false,
      error: `${requestedType} forks context and cannot be combined with agent_id or conversation_id`,
    };
  }
  const fork = async (forkSignal?: AbortSignal) => {
    const parentAgentId = resolvedParentScope?.agentId ?? getCurrentAgentId();
    const parentConversationId =
      resolvedParentScope?.conversationId ?? getConversationId() ?? "default";
    try {
      const conversation = await forkParentConversation({
        backend: getBackend(),
        parentAgentId,
        parentConversationId,
        config,
        model,
        signal: forkSignal,
      });
      forkSignal?.throwIfAborted();
      return { parentAgentId, conversationId: conversation.id };
    } catch (error) {
      throw new Error(
        `Failed to fork parent conversation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  if (config.fork && !isDispatch) {
    try {
      const forked = await fork(signal);
      effectiveAgentId = forked.parentAgentId;
      effectiveConversationId = forked.conversationId;
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  signal?.throwIfAborted();

  const { taskId, outputFile, subagentId } = spawnBackgroundSubagentTask({
    subagentType: configName,
    displayType: usesDispatchPath ? "Dispatch" : undefined,
    timeoutMs: toolCall?.dispatchTimeoutMs,
    deps:
      isDispatch && config.fork
        ? {
            spawnSubagentImpl: async (...spawnArgs) => {
              const forked = await fork(spawnArgs[4]);
              spawnArgs[5] = forked.parentAgentId;
              spawnArgs[6] = forked.conversationId;
              return spawnSubagent(...spawnArgs);
            },
          }
        : undefined,
    config: isDispatch ? { ...config, dispatchWorker: true } : config,
    prompt: inputPrompt,
    description,
    model,
    toolCallId,
    openPersistence,
    existingAgentId: effectiveAgentId,
    existingConversationId: effectiveConversationId,
    maxTurns: args.max_turns,
    clientMessageId: args.client_message_id,
    forkedContext: config.fork,
    parentScope: resolvedParentScope,
    ...callerNotification,
    environment: usesDispatchPath ? undefined : resolvedComputer.computer,
    cloudOptions: cloud.options,
  });

  const abortStartup = () =>
    backgroundTasks.get(taskId)?.abortController?.abort(signal?.reason);
  signal?.addEventListener("abort", abortStartup, { once: true });
  let linkedConversationId: string | null;
  try {
    if (signal?.aborted) abortStartup();
    linkedConversationId = await waitForBackgroundSubagentLink(
      subagentId,
      null,
      signal,
    );
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", abortStartup);
  }

  const linkedAgent = getSubagentSnapshot().agents.find(
    (a) => a.id === subagentId,
  );
  if (linkedAgent?.status === "error") {
    return {
      success: false,
      error: backgroundTasks.get(taskId)?.error ?? "Subagent launch failed",
    };
  }
  const conversationId =
    linkedConversationId ??
    linkedAgent?.conversationId ??
    effectiveConversationId ??
    null;
  if (!isDeployingExisting) void recordTaskSummary(conversationId, description);
  return {
    success: true,
    task_id: taskId,
    output_file: outputFile,
    agent_id: linkedAgent?.agentId ?? effectiveAgentId ?? null,
    conversation_id: conversationId,
  };
}
export async function task(
  args: TaskArgs,
): Promise<string | { content: string; status: "error" }> {
  if (args.command === "refresh") {
    clearSubagentConfigCache();
    const { subagents, errors } = await discoverSubagents();
    const allConfigs = await getAllSubagentConfigs();
    for (const error of errors) {
      console.warn(`Subagent discovery error: ${error.path}: ${error.message}`);
    }
    const errorSuffix = errors.length > 0 ? `, ${errors.length} error(s)` : "";
    return `Refreshed subagents list: found ${Object.keys(allConfigs).length} total (${subagents.length} custom)${errorSuffix}`;
  }
  return formatTaskLaunch(
    await launchSubagent(applySubagentPreset(args), undefined, {
      legacyArgs: args,
    }),
  );
}

export function formatTaskLaunch(
  result: SubagentLaunchResult,
): string | { content: string; status: "error" } {
  if (!result.success)
    return { content: `Error: ${result.error}`, status: "error" };
  const agentIdLine = result.agent_id ? `\nAgent ID: ${result.agent_id}` : "";
  const conversationIdLine = result.conversation_id
    ? `\nConversation ID: ${result.conversation_id}`
    : "";
  return `Task running in background with task ID: ${result.task_id}${agentIdLine}${conversationIdLine}\nOutput file: ${result.output_file}\nEvent log: ${taskEventsFileFor(result.output_file)}\n\nYou will be notified automatically when this task completes — a <task-notification> message will be delivered with the result. No need to poll or sleep-wait; continue with your current work. To see what it is doing meanwhile, Read the output file: one line per tool call, tool result, and message, live. For exact details (full tool arguments and outputs, such as a command's error), read the event log.${subagentResultReminder()}`;
}
