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
  getAllSubagentConfigs,
  type SubagentConfig,
  type SubagentMemoryScope,
  type SubagentResult,
} from "@/agent/subagents";
import { waitForBackgroundSubagentLink } from "@/agent/subagents/background-link";
import { resolveEffectiveAgentId } from "@/agent/subagents/ephemeral-subagent";
import { forkParentConversation } from "@/agent/subagents/fork-conversation";
import {
  type OpenSubagentStatusWriter,
  SubagentLifecycle,
  subagentTerminalSummary,
} from "@/agent/subagents/lifecycle";
import { spawnSubagent } from "@/agent/subagents/manager";
import { reserveSubagentSlot } from "@/agent/subagents/subagent-concurrency";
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
import type { ForwardedSkillFile } from "@/utils/forwarded-skill-files";
import { addToMessageQueue } from "@/utils/message-queue-bridge.js";
import {
  formatTaskNotification,
  resolveNotificationScope,
  taskNotificationMessage,
} from "@/utils/task-notifications.js";
import { externalFileInput, validateAgentFiles } from "./agent-files";
import {
  bindLocalSubagentTimeout,
  DispatchTimeout,
  readDispatchPartialOutput,
  runWithDispatchTimeout,
} from "./dispatch-timeout";
import {
  classifyExternalCodingAgentStartupError,
  createExternalCodingAgentConfig,
  isExternalCodingAgentType,
  resolveExternalCodingAgentMcpReminder,
  validateExternalCodingAgentMcpOptions,
} from "./external-coding-agent";
import { prepareExternalWorkerPrompt } from "./external-fork-context";
import { runExternalTurn } from "./external-turn";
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
import { startProgressNotifications } from "./subagent-progress-notifications";
import {
  buildBackgroundTaskAbortHook,
  waitForExternalWorkerStartup,
} from "./task-abort-hook.js";
import {
  applySubagentPreset,
  listSubagentTypes,
  preparedConversationConfig,
  resolveTaskAgentSelection,
  shouldForkTaskContext,
} from "./task-agent-selection";
import { parseTaskCloudOptions } from "./task-cloud-options";
import {
  recordTaskSummary,
  resolveCompletionSummary,
  resolveTaskInput,
  type TaskCompletionSummary,
} from "./task-summary";
import {
  buildTaskResultHeader,
  closeTaskProgressLog,
  openTaskProgressLog,
  serveTaskEvents,
  writeTaskTranscriptResult,
  writeTaskTranscriptStart,
} from "./task-transcript";
import { clampToolReturnText } from "./tool-return-clamp";

interface TaskArgs extends Partial<SubagentLaunchArgs> {
  cloud?: unknown;
  forwardedSkills?: ForwardedSkillFile[];
  toolCallId?: string;
  signal?: AbortSignal;
  parentScope?: { agentId: string; conversationId: string };
  notifyCaller?: boolean;
  persistenceWorkerDevice?: string;
  persistenceCloud?: AgentSandboxOptions;
}

export {
  waitForBackgroundSubagentAgentId,
  waitForBackgroundSubagentConversationId,
  waitForBackgroundSubagentLink,
} from "@/agent/subagents/background-link";

type TaskCompletion = Partial<SubagentResult> & { success: boolean };

export interface SpawnBackgroundSubagentTaskArgs {
  lifecycle?: SubagentLifecycle;
  filePaths?: string[];
  forwardedSkills?: ForwardedSkillFile[];
  openPersistence?: (subagentId: string) => OpenSubagentStatusWriter;
  taskId?: string;
  subagentType: string;
  config?: SubagentConfig;
  displayType?: string;
  prompt: string;
  description: string;
  model?: string;
  reasoningEffort?: string | null;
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
  launchTool?: "dispatch";
  cloudOptions?: AgentSandboxOptions;
  silentCompletion?: boolean;
  emitCompletionNotification?: boolean;
  claimsParentRuntime?: boolean;
  publishResult?: boolean;
  completionSummary?: TaskCompletionSummary;
  onComplete?: (result: TaskCompletion) => void | Promise<void>;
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

export function spawnBackgroundSubagentTask(
  args: SpawnBackgroundSubagentTaskArgs,
): SpawnBackgroundSubagentTaskResult {
  const remote = args.remoteFollower === true || Boolean(args.environment);
  assertBackgroundTaskCapacity(remote, args.parentScope);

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
    silentCompletion,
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
    args.launchTool,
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
  const lifecycle =
    args.lifecycle ??
    new SubagentLifecycle({
      taskId,
      description,
      openStatusWriter: args.openPersistence?.(subagentId),
    });
  const label =
    displayType === "Dispatch" || displayType === "Handoff"
      ? displayType
      : isExternalCodingAgentType(subagentType)
        ? "Handoff"
        : "Agent";
  lifecycle.attachDelivery({
    label,
    onActive: () => updateSubagent(subagentId, { hasModelOutput: true }),
    outputFile,
    format: deps?.formatTaskNotificationImpl ?? formatTaskNotification,
    deliver: shouldEmitCompletionNotification
      ? (notification: string) =>
          addToMessageQueueFn({
            kind: "task_notification",
            ...taskNotificationMessage(notification),
            ...resolvedParentScope,
            actingUserId: bgTask.actingUserId,
          })
      : undefined,
  });
  bgTask.lifecycle = lifecycle;
  bindLocalSubagentTimeout(bgTask, existingAgentId, existingConversationId);
  backgroundTasks.set(taskId, bgTask);
  registerSubagentAbortHook(
    subagentId,
    buildBackgroundTaskAbortHook(taskId, abortController),
  );
  writeTaskTranscriptStart(outputFile, description, subagentType);
  openTaskProgressLog(subagentId, outputFile, resolvedParentScope?.agentId, {
    progress:
      shouldEmitCompletionNotification && label !== "Dispatch"
        ? startProgressNotifications(bgTask, lifecycle, abortController.signal)
        : undefined,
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
      args.reasoningEffort,
      args.filePaths,
      args.forwardedSkills,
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
  const settleBackgroundTask = async (
    outcome: TaskCompletion & {
      timedOut?: boolean;
      partialOutput?: string;
      persistedState?: { agentId?: string; conversationId?: string };
      header: string;
    },
  ) => {
    if (bgTask.status !== "running") return;
    const terminal = lifecycle.settle({
      success: outcome.success,
      partial: outcome.partial,
      report: outcome.report ?? "",
      error: outcome.error,
      errorCode: outcome.errorCode,
      timedOut: outcome.timedOut,
      stopped: abortController.signal.aborted,
    });
    bgTask.status = terminal.status === "stopped" ? "failed" : terminal.status;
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
    await lifecycle.waitForTerminalPersistence();
    try {
      await onComplete?.({
        ...(outcome.partial && { partial: outcome.partial }),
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
      const callbackMessage = getErrorMessage(callbackError);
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
        label,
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
        result.partial ? "partial" : result.success ? "success" : "error",
      );
      writeTaskTranscriptResult(outputFile, result, header);
      await settleBackgroundTask({
        ...result,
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
  toolCall?: {
    localAgent?: boolean;
    handoff?: boolean;
    dispatchTimeoutMs?: number;
  },
): Promise<SubagentLaunchResult> {
  const scope = resolveNotificationScope(args.parentScope);
  const release = reserveSubagentSlot(scope);
  if (typeof release === "string") return { success: false, error: release };
  return startSubagent(
    args,
    scope,
    release,
    cloudSkillRepositories,
    toolCall,
  ).finally(release);
}

async function startSubagent(
  args: TaskArgs,
  resolvedParentScope: ReturnType<typeof resolveNotificationScope>,
  releaseSlot: () => void,
  cloudSkillRepositories?: string[],
  toolCall?: Parameters<typeof launchSubagent>[2],
): Promise<SubagentLaunchResult> {
  const spawn = (task: SpawnBackgroundSubagentTaskArgs) => {
    releaseSlot();
    return spawnBackgroundSubagentTask(task);
  };
  const isDispatch = toolCall?.dispatchTimeoutMs !== undefined;
  const localAgent = isDispatch || toolCall?.localAgent === true;
  let files: Awaited<ReturnType<typeof validateAgentFiles>>;
  try {
    files = await validateAgentFiles(args.file_paths);
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
  const prepared =
    args.subagent_type === "custom" &&
    Boolean(args.agent_id || args.conversation_id);
  if (!prepared && !toolCall?.localAgent) args = applySubagentPreset(args);
  const resolvedSelection = resolveTaskAgentSelection(args);
  if ("error" in resolvedSelection)
    return { success: false, error: resolvedSelection.error };
  const { selection } = resolvedSelection;
  const { model, reasoning_effort, toolCallId, signal } = args;
  if (
    args.client_message_id !== undefined &&
    (typeof args.client_message_id !== "string" ||
      !args.client_message_id.trim())
  )
    return {
      success: false,
      error: "client_message_id must be a non-empty string",
    };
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
  const resolvedConfig: SubagentConfig | undefined = isExternalCodingAgent
    ? createExternalCodingAgentConfig(
        externalCodingAgentType,
        shouldForkTaskContext(args),
      )
    : prepared
      ? preparedConversationConfig()
      : allConfigs[configName];
  if (!resolvedConfig) {
    return {
      success: false,
      error: `Invalid subagent_type "${configName}". Available subagent types: ${listSubagentTypes(Object.keys(allConfigs))}. Omit subagent_type for the default agent.`,
    };
  }
  const config = localAgent
    ? { ...resolvedConfig, dispatchWorker: true }
    : resolvedConfig;
  const input = resolveTaskInput(
    args,
    localAgent ? Boolean(config.fork) : shouldForkTaskContext(args),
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
    requested: localAgent ? "local" : args.computer,
    externalHarness: isExternalCodingAgent,
    handoff: toolCall?.handoff,
    subagentType: configName,
    config,
  });
  const computerError =
    localAgent && (resolvedComputer.computer || resolvedComputer.error)
      ? "Agent requires local subagent launches to be allowed."
      : resolvedComputer.error;
  if (computerError) return { success: false, error: computerError };
  const cloud = parseTaskCloudOptions(resolvedComputer.computer, args.cloud);
  if ("error" in cloud) return { success: false, error: cloud.error };
  const launchTool = localAgent ? "dispatch" : undefined;
  const workerDevice =
    (isExternalCodingAgent && args.persistenceWorkerDevice) || undefined;
  const openPersistence =
    args.notifyCaller && !workerDevice
      ? undefined
      : createLaunchSubagentPersistence(
          resolvedParentScope,
          args,
          description,
          inputPrompt,
          externalCodingAgentType ?? "letta",
          Boolean(config.fork),
          workerDevice ?? resolvedComputer.computer,
          workerDevice
            ? (args.persistenceCloud ?? cloud.options)
            : cloud.options,
          launchTool,
          isExternalCodingAgent && !resolvedComputer.computer
            ? { workerDevice }
            : undefined,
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
            files,
            computer: resolvedComputer.computer,
            prompt: inputPrompt,
            forkContext: shouldForkTaskContext(args),
            description,
            model,
            reasoningEffort: reasoning_effort,
            mcp: args.mcp,
            forwardedSkills: args.forwardedSkills,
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
            requestWorkerPersistence: Boolean(openPersistence),
            onOffline: openPersistence?.offline,
            spawn: ({ workerPersistsStatus, deviceId, ...task }) => {
              release();
              return spawn({
                ...task,
                remoteFollower: true,
                openPersistence:
                  workerPersistsStatus || !openPersistence
                    ? undefined
                    : (id) => openPersistence(id, deviceId),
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
        { signal },
      );
    } catch (error) {
      return { success: false, error: getErrorMessage(error) };
    }

    const { prompt: launchPrompt, ...imageInput } = await externalFileInput(
      worker.prompt,
      files,
      externalCodingAgentType,
    );
    signal?.throwIfAborted();
    const { taskId, outputFile, subagentId } = spawn({
      subagentType: configName,
      config,
      openPersistence,
      prompt: launchPrompt,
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
        ) => {
          const entry = [...backgroundTasks].find(
            ([, task]) => task.subagentId === workerSubagentId,
          );
          return runExternalTurn({
            mode: "launch",
            subagentId: workerSubagentId,
            options: {
              ...imageInput,
              type: externalCodingAgentType,
              taskId: entry?.[0],
              prompt,
              description,
              model,
              reasoningEffort: reasoning_effort,
              parentAgentId,
              parentConversationId: resolvedParentScope?.conversationId,
              actingUserId: resolvedParentScope?.actingUserId,
              cwd: getCurrentWorkingDirectory(),
              cloudSkillRepositories,
              forwardedSkills: args.forwardedSkills,
              mcpReminder,
              signal: childSignal,
              lifecycle: entry?.[1].lifecycle,
              onStarted: (agentId) =>
                updateSubagent(subagentId, { agentId, status: "running" }),
            },
          });
        },
      },
    });
    const agentId = await waitForExternalWorkerStartup(
      taskId,
      subagentId,
      signal,
    );
    const failed = getSubagentSnapshot().agents.find(
      (a) => a.id === subagentId && a.status === "error",
    );
    if (!agentId && failed) {
      const error = failed.error ?? `${configName} failed to start`;
      const code = classifyExternalCodingAgentStartupError(error);
      return { success: false, error, ...(code ? { error_code: code } : {}) };
    }
    return {
      success: true,
      ...(workerDevice &&
        openPersistence && { worker_persists_status: true as const }),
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
        reasoningEffort: localAgent
          ? reasoning_effort
          : (reasoning_effort ?? null),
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
  if (config.fork && !localAgent) {
    try {
      const forked = await fork(signal);
      effectiveAgentId = forked.parentAgentId;
      effectiveConversationId = forked.conversationId;
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  signal?.throwIfAborted();

  const { taskId, outputFile, subagentId } = spawn({
    subagentType: configName,
    displayType: isDispatch
      ? "Dispatch"
      : toolCall?.handoff
        ? "Handoff"
        : undefined,
    launchTool,
    timeoutMs: toolCall?.dispatchTimeoutMs,
    deps:
      localAgent && config.fork
        ? {
            spawnSubagentImpl: async (...spawnArgs) => {
              const forked = await fork(spawnArgs[4]);
              spawnArgs[5] = forked.parentAgentId;
              spawnArgs[6] = forked.conversationId;
              return spawnSubagent(...spawnArgs);
            },
          }
        : undefined,
    config,
    prompt: inputPrompt,
    filePaths: files.length ? files.map((file) => file.source) : undefined,
    forwardedSkills: args.forwardedSkills,
    description,
    model,
    reasoningEffort: config.fork ? undefined : (reasoning_effort ?? null),
    toolCallId,
    openPersistence,
    existingAgentId: effectiveAgentId,
    existingConversationId: effectiveConversationId,
    maxTurns: args.max_turns,
    clientMessageId: args.client_message_id,
    forkedContext: config.fork,
    parentScope: resolvedParentScope,
    ...callerNotification,
    environment: resolvedComputer.computer,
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
