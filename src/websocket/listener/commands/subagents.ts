import {
  runOutsideRuntimeContext,
  runWithRuntimeContext,
} from "@/runtime-context";
import { launchSubagent } from "@/tools/impl/task";
import { parseTaskCloudOptions } from "@/tools/impl/task-cloud-options";
import type {
  LaunchSubagentCommand,
  LaunchSubagentResponse,
} from "@/types/subagent-protocol";
import { getErrorMessage } from "@/utils/error";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { toSubagentLaunchArgs } from "@/websocket/listener/subagent-protocol-inbound";
import type { ConversationRuntime } from "@/websocket/listener/types";

const LAUNCH_DEDUPE_TTL_MS = 30_000;
const LAUNCH_TIMEOUT_ERROR = "Subagent launch timed out";
const launchResponses = new Map<string, Promise<LaunchSubagentResponse>>();

const pendingRepositoryLaunches = new Map<string, AbortController>();

function launchKey(parent: ConversationRuntime, requestId: string) {
  return JSON.stringify([parent.agentId, parent.conversationId, requestId]);
}

export function cancelPendingRepositoryLaunch(
  parent: ConversationRuntime,
  requestId: string,
): boolean {
  const controller = pendingRepositoryLaunches.get(
    launchKey(parent, requestId),
  );
  if (!controller) return false;
  controller.abort(new Error("Subagent launch cancelled"));
  return true;
}

export async function handleLaunchSubagentCommand(
  command: LaunchSubagentCommand,
  parent: ConversationRuntime,
  connectionId?: string,
  launch = launchSubagent,
  startupTimeoutMs = command.args.cloud_skill_repositories?.length
    ? 325_000
    : 25_000,
): Promise<LaunchSubagentResponse> {
  const response = {
    type: "launch_subagent_response" as const,
    request_id: command.request_id,
    runtime: {
      agent_id: command.runtime.agent_id,
      conversation_id: command.runtime.conversation_id,
    },
  };
  if (parent.listener.intentionallyClosed)
    return {
      ...response,
      success: false,
      error: "Runtime is no longer active",
    };
  if (
    parent.agentId !== command.runtime.agent_id ||
    parent.conversationId !== command.runtime.conversation_id
  ) {
    return {
      ...response,
      success: false,
      error: "Parent runtime does not match the launch request",
    };
  }
  const key = launchKey(parent, command.request_id);
  const cached = launchResponses.get(key);
  if (cached) {
    const result = await cached;
    if (launchResponses.get(key) === cached) return result;
    return handleLaunchSubagentCommand(
      command,
      parent,
      connectionId,
      launch,
      startupTimeoutMs,
    );
  }

  const connectionSignal = connectionId
    ? parent.listener.connections.get(connectionId)?.cancellation.signal
    : undefined;
  const pending = runLaunch(
    command,
    parent,
    connectionId,
    launch,
    startupTimeoutMs,
    connectionSignal,
    key,
    response,
  )
    .then((result) => {
      if (
        !result.success &&
        result.error !== LAUNCH_TIMEOUT_ERROR &&
        connectionSignal?.aborted
      ) {
        launchResponses.delete(key);
      } else {
        setTimeout(
          () => launchResponses.delete(key),
          LAUNCH_DEDUPE_TTL_MS,
        ).unref();
      }
      return result;
    })
    .catch((error): LaunchSubagentResponse => {
      launchResponses.delete(key);
      return { ...response, success: false, error: getErrorMessage(error) };
    });
  launchResponses.set(key, pending);
  return pending;
}

async function runLaunch(
  command: LaunchSubagentCommand,
  parent: ConversationRuntime,
  connectionId: string | undefined,
  launch: typeof launchSubagent,
  startupTimeoutMs: number,
  connectionSignal: AbortSignal | undefined,
  key: string,
  response: Pick<LaunchSubagentResponse, "type" | "request_id" | "runtime">,
): Promise<LaunchSubagentResponse> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const workerDevice = connectionId
      ? parent.listener.connections.get(connectionId)?.options.deviceId
      : undefined;
    const persistenceWorkerDevice = command.worker_persists_status
      ? workerDevice
      : undefined;
    const persistenceCloud = parseTaskCloudOptions(
      "cloud",
      persistenceWorkerDevice ? command.cloud_persistence : undefined,
    );
    if ("error" in persistenceCloud) {
      return { ...response, success: false, error: persistenceCloud.error };
    }
    const controller = new AbortController();
    const signal = connectionSignal
      ? AbortSignal.any([controller.signal, connectionSignal])
      : controller.signal;
    if (
      command.notify === "caller" &&
      command.args.cloud_skill_repositories?.length &&
      command.request_id.startsWith("launch-subagent-")
    )
      pendingRepositoryLaunches.set(key, controller);
    signal.throwIfAborted();
    let rejectTimeout!: (error: Error) => void;
    const timedOut = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    timeout = setTimeout(() => {
      const error = new Error(LAUNCH_TIMEOUT_ERROR);
      controller.abort(error);
      rejectTimeout(error);
    }, startupTimeoutMs);
    const { forwarded_skills, ...args } = command.args;
    const result = await Promise.race([
      timedOut,
      runOutsideRuntimeContext(() =>
        runWithRuntimeContext(
          {
            connectionId,
            environmentDeviceId: workerDevice,
            agentId: parent.agentId,
            conversationId: parent.conversationId,
            actingUserId: command.runtime.acting_user_id,
            workingDirectory: getConversationWorkingDirectory(
              parent.listener,
              parent.agentId,
              parent.conversationId,
            ),
            skillSources: parent.skillSources,
            bundledSkills: parent.bundledSkills,
            workspaceSandbox: parent.workspaceSandbox,
            executionSettings: parent.executionSettings,
          },
          () =>
            launch(
              {
                ...toSubagentLaunchArgs(args),
                forwardedSkills: forwarded_skills,
                ...(command.notify === "caller" &&
                  command.args.computer === undefined && { computer: "local" }),
                signal,
                toolCallId: command.tool_call_id,
                notifyCaller: command.notify === "caller",
                persistenceWorkerDevice,
                persistenceCloud: persistenceCloud.options,
                parentScope: {
                  agentId: command.runtime.agent_id,
                  conversationId: command.runtime.conversation_id,
                },
              },
              command.args.cloud_skill_repositories,
            ),
        ),
      ),
    ]);
    return { ...response, ...result };
  } catch (error) {
    return {
      ...response,
      success: false,
      error: getErrorMessage(error),
    };
  } finally {
    pendingRepositoryLaunches.delete(key);
    clearTimeout(timeout);
  }
}
