import {
  buildReflectionIntegrationMemoryScope,
  type PrepareReflectionIntegrationWorktreeResult,
  type ReflectionMemoryWorktree,
} from "@/agent/memory-worktree";
import { getBackend } from "@/backend";
import { debugWarn } from "@/utils/debug";

const INTEGRATION_CONVERSATION_ID_WAIT_MS = 30_000;

export interface ReflectionIntegrationOutcome {
  success: boolean;
  error?: string;
  conversationId?: string;
}

export type RunExplicitReflectionIntegration =
  typeof runExplicitReflectionIntegration;

export function buildReflectionIntegrationConversationTitle(
  reflectionSubagentId?: string,
): string {
  return reflectionSubagentId
    ? `Reflection integration (reflection ${reflectionSubagentId})`
    : "Reflection integration";
}

export function buildReflectionIntegrationPrompt(params: {
  worktree: ReflectionMemoryWorktree;
  instructions?: string;
  reflectionSubagentId?: string;
  prepared?: PrepareReflectionIntegrationWorktreeResult;
}): string {
  const instructions = params.instructions?.trim();
  const conflictSummary = params.prepared?.conflictSummary?.trim();
  const preparedLiveHead = params.prepared?.mergedLiveHead
    ? params.prepared.liveHead
    : undefined;
  const trailerClause = params.reflectionSubagentId
    ? ` Include the trailer \`Reflection-Subagent-ID: ${params.reflectionSubagentId}\`.`
    : "";
  const preparedSection = conflictSummary
    ? `\nA merge with the latest committed memory (${preparedLiveHead ?? "main"}) is already in progress in the reflection worktree and has conflicts (${conflictSummary}). Resolve the conflicted files while preserving the intended memory state, stage the resolved files, and commit the merge resolution in the reflection worktree.\n`
    : preparedLiveHead
      ? `\nThe latest committed memory (${preparedLiveHead}) has already been merged into the reflection branch in the reflection worktree. Compare against ${preparedLiveHead} (and original reflection commit ${params.prepared?.proposalHead ?? params.worktree.branchName}) to inspect the proposed changes.\n`
      : "";
  return `Integrate proposed reflection changes in the reflection worktree.

The user configured explicit handling for reflection merges. Work autonomously in this separate conversation; do not interrupt or add messages to the original conversation.

Reflection worktree: ${params.worktree.worktreeDir}
Your memory repository (read-only): ${params.worktree.parentMemoryDir}
Reflection branch: ${params.worktree.branchName}
Reflection base commit: ${params.worktree.baseHead}
Original reflection subagent ID: ${params.reflectionSubagentId ?? "unavailable"}
${preparedSection}
Work exclusively in the reflection worktree while refining the proposal. Start directly by checking the reflection worktree status and the proposed diff in one combined shell call; do not create a task plan or spend turns narrating routine Git checks.

Review the proposal for accuracy, placement, precision, and consistency with existing memory, then make any needed edits in the reflection worktree. If a merge is in progress, resolve all conflicts and commit the merge resolution. Otherwise, if no edits are needed, do not create another commit; if you edit the proposal, stage only those files and create one follow-up commit on top of the reflection commit without amending. Use the subject \`merge(reflection): <concise summary>\`.${trailerClause}

Do not modify the live memory repository (${params.worktree.parentMemoryDir}), do not merge into it directly, do not push, and do not remove the worktree or branch. Verify the reflection worktree is clean when you finish; the harness will land the completed reflection branch into live memory, sync it, and clean up the worktree.

Do not ask the user questions or wait for input. Handle the integration as far as you safely can and explain any remaining blocker in your final response. If integration remains incomplete, the harness will clean up this proposal without consuming the source transcript so reflection can retry later.

${instructions ? `## IMPORTANT: Additional reflection merge instructions from the user\n\nThe user explicitly configured the following instructions for this integration. Follow them carefully:\n\n<reflection-merge-instructions>\n${instructions}\n</reflection-merge-instructions>\n\n` : ""}When finished, provide a concise normal summary of what you reviewed and changed.`;
}

export async function runExplicitReflectionIntegration(params: {
  agentId: string;
  conversationId: string;
  worktree: ReflectionMemoryWorktree;
  instructions?: string;
  reflectionSubagentId?: string;
  prepared?: PrepareReflectionIntegrationWorktreeResult;
}): Promise<ReflectionIntegrationOutcome> {
  const {
    spawnBackgroundSubagentTask,
    waitForBackgroundSubagentConversationId,
  } = await import("@/tools/impl/task");
  return await new Promise<ReflectionIntegrationOutcome>((resolve) => {
    try {
      const { subagentId } = spawnBackgroundSubagentTask({
        subagentType: "general-purpose",
        displayType: "reflection integration",
        prompt: buildReflectionIntegrationPrompt({
          worktree: params.worktree,
          instructions: params.instructions,
          reflectionSubagentId: params.reflectionSubagentId,
          prepared: params.prepared,
        }),
        description: "Integrate reflection memory changes",
        existingAgentId: params.agentId,
        memoryScope: buildReflectionIntegrationMemoryScope(params.worktree),
        parentScope: {
          agentId: params.agentId,
          conversationId: params.conversationId,
        },
        silentCompletion: true,
        onComplete: (result) => {
          resolve({
            success: result.success,
            error: result.success
              ? undefined
              : (result.error ?? "Reflection integration did not complete"),
            conversationId: result.conversationId,
          });
        },
      });
      void waitForBackgroundSubagentConversationId(
        subagentId,
        INTEGRATION_CONVERSATION_ID_WAIT_MS,
      )
        .then(async (conversationId) => {
          if (!conversationId) return;
          await getBackend().updateConversation(conversationId, {
            summary: buildReflectionIntegrationConversationTitle(
              params.reflectionSubagentId,
            ),
          });
        })
        .catch((error) => {
          debugWarn(
            "memory",
            `Failed to title reflection integration conversation: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    } catch (error) {
      resolve({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
