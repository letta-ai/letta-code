import { observeSubagentState } from "@/agent/subagent-state";
import type { OpenSubagentStatusWriter } from "@/agent/subagents/lifecycle";
import type { AgentSandboxOptions } from "@/backend/api/environments";
import {
  createSubagentWriter,
  recordOfflineHandoff,
  resumeSubagentWriter,
  type SubagentLinks,
  type SubagentSpawn,
  usesCloudSubagents,
} from "@/backend/api/subagents";
import { getRuntimeActingUserAttribution } from "@/runtime-context";
import type { SubagentLaunchArgs } from "@/types/subagent-protocol";
import { formatTaskCloudRepositories } from "./task-cloud-options";

export function createLaunchSubagentPersistence(
  scope: { agentId: string; conversationId: string } | undefined,
  args: Partial<SubagentLaunchArgs>,
  description: string,
  prompt: string,
  harness: string,
  forkContext: boolean,
  computer?: string,
  cloud?: AgentSandboxOptions,
  launchTool?: "dispatch",
  worker?: { workerDevice?: string },
) {
  if (!scope || scope.conversationId === "default" || !usesCloudSubagents())
    return;
  const actingUserId = getRuntimeActingUserAttribution();
  const input: Omit<SubagentSpawn, "status"> = {
    parent_agent_id: scope.agentId,
    parent_conversation_id: scope.conversationId,
    description,
    prompt,
    harness,
    launch_tool: launchTool,
    subagent_type: args.subagent_type ?? null,
    fork_context: forkContext,
    model_config: args.model ? { model: args.model } : null,
    agent_id: args.agent_id ?? null,
    conversation_id:
      args.conversation_id === "default"
        ? null
        : (args.conversation_id ?? null),
    computer: computer ?? null,
    repositories:
      formatTaskCloudRepositories(cloud?.githubRepositories) ?? null,
    sandbox_size: cloud?.sandboxSize ?? null,
    mcp_config: args.mcp ?? null,
    worker_session_id: null,
  };
  const open =
    (
      subagentId: string,
      deviceId = worker?.workerDevice,
    ): OpenSubagentStatusWriter =>
    (status) => {
      const write = createSubagentWriter(
        { ...input, status, device_id: deviceId },
        actingUserId,
        worker !== undefined,
      );
      let resolvedLinks: SubagentLinks = {};
      observeSubagentState(subagentId, (state) => {
        const links: SubagentLinks =
          harness === "letta"
            ? {
                ...(state.agentId ? { agent_id: state.agentId } : {}),
                ...(state.conversationId && state.conversationId !== "default"
                  ? { conversation_id: state.conversationId }
                  : {}),
              }
            : state.agentId
              ? {
                  worker_session_id: worker?.workerDevice
                    ? `${state.agentId}@${worker.workerDevice}`
                    : state.agentId,
                }
              : {};
        const next = { ...resolvedLinks, ...links };
        if (JSON.stringify(next) === JSON.stringify(resolvedLinks)) return;
        resolvedLinks = next;
        write(next);
      });
      return (status, report, outcome) => {
        const writing = write({
          status,
          report,
          error_code: outcome?.errorCode,
          error_message: outcome?.error,
        });
        return worker && writing;
      };
    };
  return Object.assign(open, {
    offline: (deviceId: string) =>
      recordOfflineHandoff(input, deviceId, actingUserId),
  });
}

export function openExternalResumePersistence(
  conversationId: string,
  agentId: string,
  actingUserId: string | null | undefined,
): OpenSubagentStatusWriter {
  return (initial) => {
    const writer = resumeSubagentWriter(
      conversationId,
      { worker_session_id: agentId },
      actingUserId,
      true,
    );
    writer?.update({ status: initial });
    return (status, report, outcome) => {
      return writer?.update({
        status,
        report,
        error_code: outcome?.errorCode,
        error_message: outcome?.error,
        worker_session_id: agentId,
      });
    };
  };
}
