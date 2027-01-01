import { getResumeDataFromBackend } from "@/agent/check-approval";
import {
  buildFreshDenialApprovals,
  STALE_APPROVAL_RECOVERY_DENIAL_REASON,
} from "@/agent/turn-recovery-policy";
import { getBackend } from "@/backend";
import type { RuntimeScope } from "@/types/protocol_v2";
import { getOrCreateProcessTransport, inlineToolOwner } from "./connection";
import { replaySubscribedConnectionState } from "./connection-state-sync";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { getConversationWorkingDirectory } from "./cwd";
import { bindInlineExternalTools } from "./external-tools";
import { supportsTurnRecoveryOwner } from "./identity";
import { runDetachedListenerTask } from "./listener-task";
import {
  getRecoveryEligibility,
  hasRecoveryHandoff,
  isSyncRecoveryCurrent,
} from "./recovery-ownership";
import { isSidebandOnlyScope, withSyncRecovery } from "./runtime";
import type { ListenerTransport } from "./transport";
import { handleIncomingMessage } from "./turn";
import type { TurnLease } from "./turn-lifecycle";
import { finishListenerTurn } from "./turn-terminal";
import type { ListenerRuntime, SyncReplayOptions } from "./types";
import { scheduleListenerWarmupsAfterSync } from "./warmup";

export async function replaySyncStateForRuntime(
  listener: ListenerRuntime,
  socket: ListenerTransport,
  scope: RuntimeScope<string | null>,
  opts: SyncReplayOptions & {
    getBackend?: typeof getBackend;
    getResumeDataFromBackend?: typeof getResumeDataFromBackend;
    getRecoveryEligibility?: typeof getRecoveryEligibility;
    processIncomingMessage?: typeof handleIncomingMessage;
    scheduleWarmupsAfterSync?: (
      listener: ListenerRuntime,
      scope: RuntimeScope<string | null>,
    ) => void;
  } = {},
): Promise<void> {
  const connection = opts.connectionId
    ? listener.connections.get(opts.connectionId)
    : undefined;
  const generation = listener.connectionGeneration;
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const replay = async () => {
    await replaySubscribedConnectionState(
      listener,
      socket,
      runtime,
      scope,
      opts,
    );
    (opts.scheduleWarmupsAfterSync ?? scheduleListenerWarmupsAfterSync)(
      listener,
      scope,
    );
  };
  const declined = new Error(
    opts.externalTools
      ? "Inline external tools were not applied to a recovery lease"
      : "Interrupted turn recovery deferred",
  );
  if (!opts.resumeInterruptedTurn || opts.recoverApprovals === false) {
    if (opts.externalTools) throw declined;
    return replay();
  }
  const agentId = scope.agent_id;
  const conversationId = scope.conversation_id;
  if (
    !agentId ||
    !connection ||
    connection.writer !== socket ||
    !generation ||
    !supportsTurnRecoveryOwner(listener) ||
    runtime.turnLifecycle.kind !== "idle"
  )
    throw declined;
  const current = () =>
    isSyncRecoveryCurrent(listener, connection, generation) &&
    listener.conversationRuntimes.get(runtime.key) === runtime;
  await withSyncRecovery(runtime, async (owner) => {
    const verify = (lease?: TurnLease) => {
      const ownsTurn = lease
        ? runtime.turnLifecycle.isCurrent(lease) && !lease.signal.aborted
        : runtime.turnLifecycle.isRecovering(owner);
      if (
        !current() ||
        !ownsTurn ||
        runtime.pendingApprovalResolvers.size ||
        hasRecoveryHandoff(runtime) ||
        isSidebandOnlyScope(listener, runtime.key)
      )
        throw declined;
    };
    verify();
    const backend = (opts.getBackend ?? getBackend)();
    const agent = await backend.retrieveAgent(agentId);
    verify();
    const data = await (
      opts.getResumeDataFromBackend ?? getResumeDataFromBackend
    )(agent, conversationId, {
      includeMessageHistory: false,
      throwOnReadError: true,
    });
    verify();
    if (
      data.conversation &&
      (data.conversation.id !== conversationId ||
        data.conversation.agent_id !== agentId)
    )
      throw declined;
    const last = await backend.latestConversationRun(conversationId);
    verify();
    if (
      last &&
      ((last.agent_id && last.agent_id !== agentId) ||
        (last.conversation_id && last.conversation_id !== conversationId) ||
        !last.status ||
        !["completed", "failed", "expired", "cancelled"].includes(last.status))
    )
      throw declined;
    if (!data.pendingApprovals.length) {
      await replay();
      verify();
      return true;
    }
    if (
      !last ||
      (await (opts.getRecoveryEligibility ?? getRecoveryEligibility)(
        runtime,
      )) !== "owned"
    )
      throw declined;
    verify();
    const approvals = buildFreshDenialApprovals(
      data.pendingApprovals,
      STALE_APPROVAL_RECOVERY_DENIAL_REASON,
    );
    if (!approvals.length) throw declined;
    const inlineExternalTools = bindInlineExternalTools(runtime, {
      externalTools: opts.externalTools,
      connectionId: connection.id,
      inlineToolOwner: inlineToolOwner(listener, connection.id),
    });
    if (opts.externalTools && !inlineExternalTools) throw declined;
    const lease = runtime.turnLifecycle.begin({
      recoveryOwner: owner,
      origin: "approval_recovery",
      workingDirectory: getConversationWorkingDirectory(
        listener,
        agentId,
        conversationId,
      ),
      inlineExternalTools,
    });
    const cancel = () => {
      if (runtime.turnLifecycle.isCurrent(lease))
        runtime.turnLifecycle.requestCancellation({ cause: "transport" });
    };
    connection.cancellation.signal.addEventListener("abort", cancel, {
      once: true,
    });
    const release = () => {
      connection.cancellation.signal.removeEventListener("abort", cancel);
      if (runtime.turnLifecycle.isCurrent(lease)) {
        cancel();
        finishListenerTurn(runtime, lease, {
          stopReason: "cancelled",
          conversationId,
          agentId,
        });
      }
    };
    try {
      await replay();
      verify(lease);
    } catch (error) {
      release();
      throw error;
    }
    runtime.pendingInterruptedResults = null;
    runtime.pendingInterruptedContext = null;
    runtime.pendingInterruptedToolCallIds = null;
    runDetachedListenerTask("sync_resume", async () => {
      try {
        await (opts.processIncomingMessage ?? handleIncomingMessage)(
          {
            type: "message",
            connectionId: connection.id,
            agentId,
            conversationId,
            suppressActingUserFallback: true,
            terminalConsumerIds: opts.terminalConsumerId
              ? [opts.terminalConsumerId]
              : undefined,
            messages: [
              { type: "approval", approvals, otid: crypto.randomUUID() },
            ],
          },
          getOrCreateProcessTransport(listener),
          runtime,
          opts.onStatusChange,
          connection.id,
          undefined,
          lease,
          undefined,
          current,
        );
      } finally {
        release();
      }
    });
    return true;
  });
}
