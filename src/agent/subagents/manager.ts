import { platform } from "node:os";
import { getConversationId } from "@/agent/context";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { detectMemoryFormat } from "@/agent/memory-format";
import { getSubagents, updateSubagent } from "@/agent/subagent-state.js";
import {
  cleanupSubagentScratchDirs,
  wrapSubagentLauncher,
} from "@/agent/subagents/sandbox";
import { getSessionAccessToken } from "@/auth/org-credentials-session";
import {
  type BackendMode,
  getBackend,
  getLocalBackendStorageDir,
} from "@/backend";
import {
  type AgentSandboxOptions,
  SUBAGENT_CLOUD_OPTIONS_ENV,
} from "@/backend/api/environments";
import { buildAgentReference } from "@/cli/helpers/app-urls";
import {
  INTERRUPTED_BY_USER,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from "@/constants";
import { cliPermissions } from "@/permissions/cli-permissions-instance";
import { resolveAllowedMemoryRoots } from "@/permissions/memory-paths";
import { sessionPermissions } from "@/permissions/session";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserId,
  getRuntimeContext,
  runWithRuntimeContext,
} from "@/runtime-context";
import {
  getRuntimeExecutionEnv,
  RUNTIME_ALLOWED_TOOLS_ENV,
} from "@/runtime-execution-settings";
import { settingsManager } from "@/settings-manager";
import { SUBAGENT_FILE_PATHS_ENV } from "@/tools/impl/agent-files";
import { debugLog, debugWarn } from "@/utils/debug";
import { getErrorMessage } from "@/utils/error";
import {
  electronRunAsNodeEnv,
  resolveLettaCliLauncher,
} from "@/utils/letta-cli-launcher";
import {
  DISPATCH_WORKER_ENV,
  LISTENER_CONNECTION_ENV,
} from "@/utils/subagent-launch-marker";
import { isSubagentStdoutLostError } from "@/utils/subagent-stdout-failure";
import { wrapManagedWorkloadLauncher } from "@/utils/systemd-workload-scope";
import {
  getAllSubagentConfigs,
  resolveSubagentConfigForMemoryFormat,
  type SubagentConfig,
  type SubagentMemoryScope,
  type SubagentResult,
  type SubagentSandboxProfile,
} from ".";
import { buildSubagentPrompt } from "./context-budget";
import {
  getEffectiveAgentId,
  resolveEffectiveAgentId,
  shouldRunSubagentEphemerally,
} from "./ephemeral-subagent";
import {
  createDetachedWorkerConversation,
  createDispatchConversation,
} from "./fresh-worker-conversation";
import { launchSameComputerListenerSubagent } from "./listener-subagent-launch";
import { allocateSubagentName } from "./names";
import { SUBAGENT_REASONING_EFFORT_ENV } from "./reasoning-effort";
import { collectRemoteTurnResult } from "./remote-turn-wait";
import { NO_BASE_TOOL_SUBAGENT_TYPES } from "./subagent-conversation";
import { resolveSubagentHarnessTools } from "./subagent-depth";
import {
  composeSubagentChildEnv,
  resolveSubagentInheritedPrimaryRoot,
  resolveSubagentWorkingDirectory,
} from "./subagent-launcher";
import {
  getCurrentBillingTier,
  getPrimaryAgentModelHandle,
  type ParentModelLimits,
  resolveSubagentModel,
} from "./subagent-model";
import { spawnSubagentProcess } from "./subagent-process";
import {
  buildDeploySystemReminder,
  buildForkSystemReminder,
  shouldPrependDeploySystemReminder,
} from "./subagent-reminders";
import {
  describeSubagentExit,
  type ExecutionState,
  flushPendingProgressText,
  hasSuccessfulToolCall,
  looksLikeTruncatedStreamJson,
  parseResultFromStdout,
  processStreamEvent,
} from "./subagent-stream";

function isProviderNotSupportedError(errorOutput: string): boolean {
  return (
    errorOutput.includes("Provider") &&
    errorOutput.includes("is not supported") &&
    errorOutput.includes("supported providers:")
  );
}

interface BuildSubagentArgsOptions {
  backendMode?: BackendMode;
  promptTransport?: "argv" | "stdin";
  platform?: NodeJS.Platform;
  extraTools?: string[];
  parentAgentId?: string | null;
  systemPromptOverride?: string;
  environment?: string;
  clientMessageId?: string;
  ephemeral?: boolean;
}

export function buildSubagentArgs(
  type: string,
  config: SubagentConfig,
  model: string | null,
  userPrompt: string,
  existingAgentId?: string,
  existingConversationId?: string,
  maxTurns?: number,
  options: BuildSubagentArgsOptions = {},
): string[] {
  const args: string[] = [];
  const runtimePlatform = options.platform ?? platform();
  const isDeployingExisting = Boolean(
    existingAgentId || existingConversationId,
  );

  if (options.backendMode) {
    args.push("--backend", options.backendMode);
  }

  if (options.clientMessageId !== undefined)
    args.push("--client-message-id", options.clientMessageId);

  if (options.environment) {
    args.push("--computer", options.environment, "--no-wait");
  }

  if (isDeployingExisting) {
    if (existingConversationId) {
      if (existingConversationId === "default" && existingAgentId) {
        args.push("--agent", existingAgentId);
      }
      args.push("--conv", existingConversationId);
    } else if (existingAgentId) {
      args.push("--agent", existingAgentId, "--new");
    }
  } else {
    args.push(options.ephemeral ? "--ephemeral" : "--new-agent");
    if (options.systemPromptOverride) {
      args.push("--system-custom", options.systemPromptOverride);
    } else {
      args.push("--system", type);
    }
    if (!options.ephemeral) {
      const subagentTags = [`type:${type}`];
      if (options.parentAgentId) {
        subagentTags.push(`parent:${options.parentAgentId}`);
      }
      args.push("--tags", subagentTags.join(","));
    }
    if (model) {
      args.push("--model", model);
    }

    if (type === "reflection" && runtimePlatform !== "win32") {
      args.push("--no-system-info-reminder");
    }
    if (type === "reflection" || type === "memory") {
      args.push("--no-skills");
    }

    if (NO_BASE_TOOL_SUBAGENT_TYPES.has(type) && !options.ephemeral) {
      args.push("--base-tools", "none");
    }
  }

  if (options.promptTransport !== "stdin") {
    args.push("-p", buildSubagentPrompt(type, config, userPrompt));
  }
  args.push("--output-format", "stream-json");
  args.push("--permission-mode", "unrestricted");

  const parentAllowedTools = cliPermissions.getAllowedTools();
  const sessionAllowRules = sessionPermissions.getRules().allow || [];
  const subagentTools =
    config.allowedTools !== "all" && Array.isArray(config.allowedTools)
      ? config.allowedTools
      : [];
  const combinedAllowedTools = [
    ...new Set([...parentAllowedTools, ...sessionAllowRules, ...subagentTools]),
  ];
  if (combinedAllowedTools.length > 0) {
    args.push("--allowedTools", combinedAllowedTools.join(","));
  }

  const parentDisallowedTools = cliPermissions.getDisallowedTools();
  if (parentDisallowedTools.length > 0) {
    args.push("--disallowedTools", parentDisallowedTools.join(","));
  }

  if (
    !config.fork &&
    config.allowedTools !== "all" &&
    Array.isArray(config.allowedTools) &&
    config.allowedTools.length > 0
  ) {
    const scopedTools = Array.from(
      new Set([...(config.allowedTools ?? []), ...(options.extraTools ?? [])]),
    );
    args.push("--tools", scopedTools.join(","));
  }

  if (maxTurns !== undefined && maxTurns > 0) {
    args.push("--max-turns", String(maxTurns));
  }

  if (config.skills.length > 0) {
    args.push("--pre-load-skills", config.skills.join(","));
  }

  return args;
}

function newExecutionState(
  agentId: string | null,
  conversationId: string | null,
  parentAgentId?: string | null,
): ExecutionState {
  return {
    parentAgentId,
    agentId: agentId,
    conversationId: conversationId,
    finalResult: null,
    finalError: null,
    enqueueReceipt: null,
    resultStats: null,
    displayedToolCalls: new Set(),
    toolCallStatuses: new Map(),
  };
}

async function executeSubagent(
  type: string,
  config: SubagentConfig,
  model: string | null,
  userPrompt: string,
  subagentId: string,
  isRetry = false,
  signal?: AbortSignal,
  existingAgentId?: string,
  existingConversationId?: string,
  maxTurns?: number,
  parentAgentIdOverride?: string,
  transcriptPath?: string,
  memoryScope?: SubagentMemoryScope,
  systemPromptOverride?: string,
  environment?: string,
  actingUserIdOverride?: string | null,
  parentAgentName?: string | null,
  parentModelLimits?: ParentModelLimits,
  parentConversationId?: string,
  clientMessageId?: string,
  cloudOptions?: AgentSandboxOptions,
  onSpawn?: () => void,
  reasoningEffort?: string,
  filePaths?: string[],
): Promise<SubagentResult> {
  const withModel = (result: SubagentResult): SubagentResult =>
    model ? { ...result, model } : result;

  if (signal?.aborted) {
    return withModel({
      agentId: "",
      report: "",
      success: false,
      error: INTERRUPTED_BY_USER,
    });
  }

  if (model) {
    updateSubagent(subagentId, { model });
  }

  try {
    const activeBackend = getBackend();
    const backendMode: BackendMode = activeBackend.capabilities.localMemfs
      ? "local"
      : "api";
    const boundedUserPrompt = buildSubagentPrompt(type, config, userPrompt);

    let parentAgentId = resolveEffectiveAgentId(parentAgentIdOverride);
    if (!parentAgentId) {
      try {
        parentAgentId = getEffectiveAgentId();
      } catch {}
    }

    const ephemeral = shouldRunSubagentEphemerally({
      backendMode,
      subagentType: type,
      existingAgentId,
      existingConversationId,
      environment,
    });
    const extraTools = resolveSubagentHarnessTools(type, config);
    const settings = await settingsManager.getSettingsWithSecureTokens();
    const inheritedApiKey =
      (await getSessionAccessToken()) ||
      process.env.LETTA_API_KEY ||
      settings.env?.LETTA_API_KEY;
    const inheritedBaseUrl =
      process.env.LETTA_BASE_URL || settings.env?.LETTA_BASE_URL;
    const inheritedMemoryRoots = resolveAllowedMemoryRoots({
      currentAgentId: parentAgentId ?? null,
      env: getRuntimeExecutionEnv(
        process.env,
        getRuntimeContext()?.executionSettings,
      ),
    });
    const effectiveLaunchProfile = memoryScope
      ? "memory-subagent"
      : config.launchProfile;
    const effectiveSandbox: SubagentSandboxProfile = memoryScope
      ? "memory-write"
      : config.sandbox;
    const localBackendStorageDir =
      backendMode === "local" ? getLocalBackendStorageDir() : null;
    const inheritedPrimaryRoot = resolveSubagentInheritedPrimaryRoot({
      backendMode,
      parentAgentId,
      inheritedPrimaryRoot: inheritedMemoryRoots.primaryRoot,
      localBackendStorageDir,
    });
    const subagentWorkingDirectory = resolveSubagentWorkingDirectory(
      { ...process.env, USER_CWD: getCurrentWorkingDirectory() },
      getCurrentWorkingDirectory(),
      {
        subagentType: type,
        launchProfile: effectiveLaunchProfile,
        inheritedPrimaryRoot,
        memoryScope,
      },
    );
    const parentProcessEnv: NodeJS.ProcessEnv = {
      ...getRuntimeExecutionEnv(
        process.env,
        getRuntimeContext()?.executionSettings,
      ),
      USER_CWD: subagentWorkingDirectory,
    };
    const childEnv = composeSubagentChildEnv({
      parentProcessEnv,
      listenerConnectionId: getRuntimeContext()?.connectionId,
      backendMode,
      localBackendStorageDir,
      parentAgentId,
      subagentType: type,
      parentConversationId,
      parentModelLimits:
        existingAgentId || existingConversationId
          ? undefined
          : parentModelLimits,
      launchProfile: effectiveLaunchProfile,
      sandbox: effectiveSandbox,
      inheritedPrimaryRoot,
      memoryScope,
      inheritedApiKey,
      inheritedBaseUrl,
      actingUserId: actingUserIdOverride,
      transcriptPath,
      subagentId,
      subagentSummary:
        existingAgentId || existingConversationId
          ? undefined
          : getSubagents().find((agent) => agent.id === subagentId)
              ?.description,
      subagentName:
        existingAgentId || existingConversationId
          ? undefined
          : allocateSubagentName(parentAgentName),
    });

    delete childEnv[RUNTIME_ALLOWED_TOOLS_ENV];
    if (
      config.fork &&
      Array.isArray(config.allowedTools) &&
      config.allowedTools.length > 0
    ) {
      childEnv[RUNTIME_ALLOWED_TOOLS_ENV] = config.allowedTools.join(",");
    }
    if (config.dispatchWorker) childEnv[DISPATCH_WORKER_ENV] = "1";
    else delete childEnv[DISPATCH_WORKER_ENV];
    if (config.detachedWorker) {
      delete childEnv.MEMORY_DIR;
      delete childEnv.LETTA_MEMORY_DIR;
    }
    delete childEnv[SUBAGENT_CLOUD_OPTIONS_ENV];
    if (cloudOptions)
      childEnv[SUBAGENT_CLOUD_OPTIONS_ENV] = JSON.stringify(cloudOptions);

    delete childEnv[SUBAGENT_REASONING_EFFORT_ENV];
    if (reasoningEffort !== undefined && !config.detachedWorker)
      childEnv[SUBAGENT_REASONING_EFFORT_ENV] = reasoningEffort;

    delete childEnv[SUBAGENT_FILE_PATHS_ENV];
    if (filePaths)
      childEnv[SUBAGENT_FILE_PATHS_ENV] = JSON.stringify(filePaths);
    const receipt = await launchSameComputerListenerSubagent({
      filePaths,
      backend: activeBackend,
      connectionId: childEnv[LISTENER_CONNECTION_ENV],
      environment,
      launchProfile: effectiveLaunchProfile,
      sandbox: effectiveSandbox,
      ephemeral,
      fork: config.fork,
      preparedDetached: config.detachedWorker,
      existingAgentId,
      existingConversationId,
      type,
      model,
      systemPromptOverride,
      parentAgentId,
      parentConversationId,
      allowedTools: config.allowedTools,
      extraTools,
      skills: config.skills,
      maxTurns,
      cwd: subagentWorkingDirectory,
      env: childEnv,
      prompt: boundedUserPrompt,
      clientMessageId,
      signal,
    });
    if (receipt) {
      if (!signal?.aborted) {
        updateSubagent(subagentId, { status: "running" });
        onSpawn?.();
      }
      return withModel(
        await collectRemoteTurnResult(
          receipt,
          newExecutionState(receipt.agent_id, receipt.conversation_id),
          subagentId,
          signal,
        ),
      );
    }

    const cliArgs = buildSubagentArgs(
      type,
      config,
      model,
      userPrompt,
      existingAgentId,
      existingConversationId,
      maxTurns,
      {
        backendMode,
        promptTransport: "stdin",
        extraTools,
        parentAgentId,
        systemPromptOverride,
        environment,
        clientMessageId,
        ephemeral,
      },
    );

    const parentScratchpad = parentProcessEnv.LETTA_SCRATCHPAD?.trim();
    const generatedChildScratchpad =
      !parentScratchpad && childEnv.LETTA_SCRATCHPAD
        ? childEnv.LETTA_SCRATCHPAD
        : undefined;
    const launcher = resolveLettaCliLauncher(cliArgs);
    signal?.throwIfAborted();
    const sandbox = await wrapSubagentLauncher({
      launcher,
      sandbox: effectiveSandbox,
      launchProfile: effectiveLaunchProfile,
      backendMode,
      memoryRoots: inheritedMemoryRoots.roots,
      inheritedPrimaryRoot,
      memoryScope,
      parentAgentId,
      existingAgentId,
      transcriptPath,
      localBackendStorageDir,
      scratchDir: generatedChildScratchpad,
      scratchpadDir: childEnv.LETTA_SCRATCHPAD,
      subagentId,
      cwd: subagentWorkingDirectory,
      env: childEnv,
    });
    const spawnLauncher = sandbox
      ? { command: sandbox.command, args: sandbox.args }
      : launcher;
    const spawnEnv = {
      ...childEnv,
      ...sandbox?.sandboxEnv,
      ...electronRunAsNodeEnv(launcher.command),
    };
    if (sandbox) {
      debugLog(
        "subagent",
        `${effectiveSandbox} subagent child sandboxed via ${sandbox.backend}`,
      );
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const state = newExecutionState(
      existingAgentId ?? null,
      existingConversationId ?? null,
      parentAgentId,
    );
    let stdoutBuffer = "";
    let exitCode: number | null;
    let exitSignal: NodeJS.Signals | null;
    let wasAborted = false;

    try {
      const managedLauncher = wrapManagedWorkloadLauncher(
        [spawnLauncher.command, ...spawnLauncher.args],
        { env: spawnEnv },
      );
      const [managedCommand, ...managedArgs] = managedLauncher;
      if (!managedCommand) {
        throw new Error("Subagent executable is required");
      }
      signal?.throwIfAborted();
      const runningProcess = spawnSubagentProcess(managedCommand, managedArgs, {
        cwd: subagentWorkingDirectory,
        env: spawnEnv,
        signal,
        forceKillGraceMs:
          process.env[DISPATCH_WORKER_ENV] === "1" ? 250 : undefined,
      });
      const proc = runningProcess.process;
      proc.stdin.on("error", () => {});
      proc.stdin.end(boundedUserPrompt);

      proc.once("spawn", () => {
        updateSubagent(subagentId, { status: "running" });
        onSpawn?.();
      });

      proc.stdout.on("data", (data: Buffer | string) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        stdoutChunks.push(chunk);
        stdoutBuffer += chunk.toString("utf-8");

        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? "";

        for (const line of lines) {
          processStreamEvent(line, state, subagentId, !environment);
        }
      });

      proc.stderr.on("data", (data: Buffer) => {
        stderrChunks.push(data);
      });

      const flushPartialOutput = () =>
        flushPendingProgressText(state, subagentId);
      signal?.addEventListener("abort", flushPartialOutput, { once: true });
      const completion = await runningProcess.completion.finally(() =>
        signal?.removeEventListener("abort", flushPartialOutput),
      );
      exitCode = completion.exitCode;
      exitSignal = completion.exitSignal;
      wasAborted = runningProcess.wasAborted();
    } finally {
      await cleanupSubagentScratchDirs(
        [generatedChildScratchpad, sandbox?.scratchDir],
        parentScratchpad,
      );
    }

    if (stdoutBuffer.length > 0) {
      processStreamEvent(stdoutBuffer, state, subagentId, !environment);
    }
    flushPendingProgressText(state, subagentId);

    if (wasAborted) {
      return withModel({
        agentId: state.agentId || "",
        conversationId: state.conversationId || undefined,
        report: "",
        success: false,
        error: INTERRUPTED_BY_USER,
      });
    }

    if (state.partialResult && !state.finalError)
      return withModel(state.partialResult);

    const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();

    if (exitCode !== 0) {
      if (
        !isRetry &&
        !filePaths &&
        !(config.dispatchWorker && !config.fork) &&
        !config.detachedWorker &&
        (type !== "custom" || !existingConversationId) &&
        isProviderNotSupportedError(stderr)
      ) {
        const { handle: primaryModel } = await getPrimaryAgentModelHandle({
          agentId: parentAgentIdOverride,
        });
        if (primaryModel) {
          return executeSubagent(
            type,
            config,
            primaryModel,
            userPrompt,
            subagentId,
            true,
            signal,
            undefined,
            undefined,
            maxTurns,
            parentAgentIdOverride,
            transcriptPath,
            memoryScope,
            systemPromptOverride,
            environment,
            actingUserIdOverride,
            parentAgentName,
            parentModelLimits,
            parentConversationId,
            clientMessageId,
            cloudOptions,
            onSpawn,
            reasoningEffort,
            filePaths,
          );
        }
      }

      if (!isRetry && !filePaths && isSubagentStdoutLostError(stderr)) {
        debugWarn(
          "subagent",
          `Subagent ${subagentId} lost stdout before its result envelope; retrying once`,
        );
        return executeSubagent(
          type,
          config,
          model,
          userPrompt,
          subagentId,
          true,
          signal,
          existingAgentId,
          existingConversationId,
          maxTurns,
          parentAgentIdOverride,
          transcriptPath,
          memoryScope,
          systemPromptOverride,
          environment,
          actingUserIdOverride,
          parentAgentName,
          parentModelLimits,
          parentConversationId,
          clientMessageId,
          cloudOptions,
          onSpawn,
          reasoningEffort,
          filePaths,
        );
      }

      const propagatedError = state.finalError?.trim();

      return withModel({
        agentId: state.agentId || "",
        conversationId: state.conversationId || undefined,
        report: "",
        success: false,
        error:
          propagatedError || describeSubagentExit(exitCode, exitSignal, stderr),
      });
    }

    if (state.enqueueReceipt) {
      return withModel(
        await collectRemoteTurnResult(
          state.enqueueReceipt,
          state,
          subagentId,
          signal,
        ),
      );
    }

    if (state.finalResult !== null) {
      const toolFailureError =
        type === "reflection" && !hasSuccessfulToolCall(state)
          ? "Reflection could not complete because it did not finish a successful tool call."
          : undefined;
      const completionError = state.finalError ?? toolFailureError;
      return withModel({
        agentId: state.agentId || "",
        conversationId: state.conversationId || undefined,
        report: state.finalResult,
        success: !completionError,
        error: completionError,
        totalTokens: state.resultStats?.totalTokens,
        stepCount: state.resultStats?.stepCount,
        durationMs: state.resultStats?.durationMs,
      });
    }

    if (state.finalError) {
      debugWarn(
        "subagent",
        `Subagent ${subagentId} (agentId=${state.agentId}) exited with captured error: ${state.finalError}. ` +
          `exitCode=${exitCode}, stderr=${stderr.length} bytes`,
      );
      return withModel({
        agentId: state.agentId || "",
        conversationId: state.conversationId || undefined,
        report: "",
        success: false,
        error: state.finalError,
        totalTokens: state.resultStats?.totalTokens,
        stepCount: state.resultStats?.stepCount,
        durationMs: state.resultStats?.durationMs,
      });
    }

    debugWarn(
      "subagent",
      `Subagent ${subagentId} (agentId=${state.agentId}) exited cleanly (exitCode=${exitCode}) ` +
        `but no result event was captured during streaming. ` +
        `stdout=${Buffer.concat(stdoutChunks).length} bytes, stderr=${stderr.length} bytes`,
    );

    const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
    debugLog(
      "subagent",
      `Falling back to parseResultFromStdout for ${subagentId} (agentId=${state.agentId}). ` +
        `stdout=${stdout.length} bytes, stderr=${stderr.length} bytes, exitCode=${exitCode}`,
    );
    const result = parseResultFromStdout(stdout, state.agentId);
    if (!result.success) {
      debugWarn(
        "subagent",
        `parseResultFromStdout failed for ${subagentId}: ${result.error}. ` +
          `stdout first 500 chars: ${stdout.slice(0, 500)}`,
      );
      if (!isRetry && !filePaths && looksLikeTruncatedStreamJson(stdout)) {
        debugWarn(
          "subagent",
          `Subagent ${subagentId} stdout ends mid-line with no result envelope; retrying once`,
        );
        return executeSubagent(
          type,
          config,
          model,
          userPrompt,
          subagentId,
          true,
          signal,
          existingAgentId,
          existingConversationId,
          maxTurns,
          parentAgentIdOverride,
          transcriptPath,
          memoryScope,
          systemPromptOverride,
          environment,
          actingUserIdOverride,
          parentAgentName,
          parentModelLimits,
          parentConversationId,
          clientMessageId,
          cloudOptions,
          onSpawn,
          reasoningEffort,
          filePaths,
        );
      }
    }
    return withModel(result);
  } catch (error) {
    return withModel({
      agentId: "",
      report: "",
      success: false,
      error: signal?.aborted ? INTERRUPTED_BY_USER : getErrorMessage(error),
    });
  }
}

async function spawnSubagentInContext(
  type: string,
  prompt: string,
  userModel: string | undefined,
  subagentId: string,
  signal?: AbortSignal,
  existingAgentId?: string,
  existingConversationId?: string,
  maxTurns?: number,
  forkedContext?: boolean,
  parentAgentId?: string,
  transcriptPath?: string,
  parentConversationId?: string,
  memoryScope?: SubagentMemoryScope,
  systemPromptOverride?: string,
  environment?: string,
  actingUserId?: string | null,
  resolvedConfig?: SubagentConfig,
  clientMessageId?: string,
  cloudOptions?: AgentSandboxOptions,
  onSpawn?: () => void,
  reasoningEffort?: string | null,
  filePaths?: string[],
): Promise<SubagentResult> {
  const launchActingUserId =
    actingUserId !== undefined
      ? actingUserId
      : getRuntimeContext()?.suppressActingUserFallback
        ? null
        : getRuntimeActingUserId();
  let config = resolvedConfig ?? (await getAllSubagentConfigs())[type];
  if (!config) {
    return {
      agentId: "",
      report: "",
      success: false,
      error: `Unknown subagent type: ${type}`,
    };
  }

  const isDeployingExisting = Boolean(
    existingAgentId || existingConversationId,
  );

  const activeBackend = getBackend();
  const backendMode: BackendMode = activeBackend.capabilities.localMemfs
    ? "local"
    : "api";
  let resolvedParentAgentId = resolveEffectiveAgentId(parentAgentId);
  if (!resolvedParentAgentId) {
    try {
      resolvedParentAgentId = getEffectiveAgentId();
    } catch {}
  }
  let resolvedParentConversationId = parentConversationId;
  if (!resolvedParentConversationId) {
    try {
      resolvedParentConversationId = getConversationId() ?? undefined;
    } catch {}
  }
  const {
    handle: parentModelHandle,
    agent: parentAgent,
    modelLimits: parentModelLimits,
    reasoningEffort: parentEffort,
  } = await getPrimaryAgentModelHandle({
    agentId: resolvedParentAgentId,
    conversationId: resolvedParentConversationId,
  });
  const formatConfig = resolveSubagentConfigForMemoryFormat(
    config,
    resolvedParentAgentId
      ? detectMemoryFormat(
          getScopedMemoryFilesystemRoot(resolvedParentAgentId),
          activeBackend.capabilities.localMemfs,
        )
      : "memfs-v1",
    activeBackend.capabilities.localMemfs,
  );
  const effectiveSystemPromptOverride =
    systemPromptOverride ??
    (formatConfig.systemPrompt !== config.systemPrompt
      ? formatConfig.systemPrompt
      : undefined);
  config = formatConfig;
  const billingTier = await getCurrentBillingTier();

  const model = isDeployingExisting
    ? null
    : await resolveSubagentModel({
        userModel,
        recommendedModel: config.recommendedModel,
        recommendedModelSource: config.recommendedModelSource,
        parentModelHandle,
        billingTier,
        subagentType: type,
        backendMode,
        serverInheritsParentModel:
          parentAgent !== null &&
          shouldRunSubagentEphemerally({
            backendMode,
            subagentType: type,
            existingAgentId,
            existingConversationId,
            environment,
          }),
      });
  const effectiveReasoningEffort =
    reasoningEffort === null
      ? !isDeployingExisting
        ? parentEffort
        : undefined
      : reasoningEffort;
  const newDispatch =
    config.dispatchWorker && !config.fork && !isDeployingExisting;
  if (newDispatch || config.detachedWorker) {
    if (!resolvedParentAgentId) {
      throw new Error("A worker conversation requires a parent agent");
    }
    if (newDispatch) {
      const dispatchAgentId = parentAgentId ?? resolvedParentAgentId;
      existingConversationId = await createDispatchConversation(
        activeBackend,
        dispatchAgentId,
        model,
        signal,
      );
      existingAgentId = dispatchAgentId;
    } else {
      existingConversationId = await createDetachedWorkerConversation(
        activeBackend,
        {
          parentAgentId: resolvedParentAgentId,
          type,
          model,
          reasoningEffort: effectiveReasoningEffort,
          systemPromptOverride: effectiveSystemPromptOverride,
          signal,
          actingUserId: launchActingUserId,
        },
      );
    }
  }
  let finalPrompt = prompt;
  if (newDispatch && type !== "general-purpose" && config.systemPrompt) {
    finalPrompt = `${SYSTEM_REMINDER_OPEN}
${config.systemPrompt}
${SYSTEM_REMINDER_CLOSE}

${prompt}`;
  }
  if (
    (type !== "custom" || forkedContext) &&
    isDeployingExisting &&
    resolvedParentAgentId
  ) {
    try {
      const cachedParent =
        parentAgent ??
        (await getBackend().retrieveAgent(resolvedParentAgentId));
      if (forkedContext) {
        const systemReminder = buildForkSystemReminder(type, backendMode);
        finalPrompt = systemReminder + prompt;
      } else if (
        shouldPrependDeploySystemReminder(
          existingAgentId,
          resolvedParentAgentId,
        )
      ) {
        const systemReminder = buildDeploySystemReminder(
          cachedParent.name ?? "",
          resolvedParentAgentId,
        );
        finalPrompt = systemReminder + prompt;
      }
    } catch {}
  }

  if (
    !environment &&
    (forkedContext ||
      (type === "custom" && effectiveReasoningEffort === undefined)) &&
    existingConversationId
  ) {
    const forkAgentURL = existingAgentId
      ? buildAgentReference(existingAgentId, {
          conversationId: existingConversationId,
        })
      : undefined;
    updateSubagent(subagentId, {
      agentId: existingAgentId,
      agentURL: forkAgentURL,
      conversationId: existingConversationId,
    });
  }

  return executeSubagent(
    type,
    config,
    model,
    finalPrompt,
    subagentId,
    false,
    signal,
    existingAgentId,
    existingConversationId,
    maxTurns,
    resolvedParentAgentId,
    transcriptPath,
    memoryScope,
    effectiveSystemPromptOverride,
    environment,
    launchActingUserId,
    parentAgent?.name,
    parentModelLimits,
    resolvedParentConversationId,
    clientMessageId,
    cloudOptions,
    onSpawn,
    effectiveReasoningEffort,
    filePaths,
  );
}

export function spawnSubagent(
  ...args: Parameters<typeof spawnSubagentInContext>
): Promise<SubagentResult> {
  return runWithRuntimeContext(
    { ...getRuntimeContext(), workingDirectory: getCurrentWorkingDirectory() },
    () => spawnSubagentInContext(...args),
  );
}
