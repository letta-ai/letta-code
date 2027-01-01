import type { getResumeDataFromBackend } from "@/agent/check-approval";
import type { getBackend } from "@/backend";
import type { getTeleportStatus } from "@/backend/api/environments";
import type { InlineExternalTools } from "@/types/protocol_v2";
import type { setConversationWorkingDirectory } from "@/websocket/listener/cwd";
import type { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import type {
  canRecoverConversation,
  RecoveryAuthority,
} from "@/websocket/listener/recovery-ownership";
import { pendingTurnCommit } from "@/websocket/listener/state/turn-scope";
import type { handleIncomingMessage } from "@/websocket/listener/turn";
import type { createTurnFinishedStore } from "@/websocket/listener/turn-finished-replay";
import type {
  ConversationRuntime,
  ListenerConnectionState,
  ListenerRuntime,
} from "@/websocket/listener/types";
import { retireAcknowledgedRecoveryClaim } from "./recovery-claim-completion";
import type { ScheduleRecoveryRetry } from "./scoped-recovery";
export type RecoveryDependencies = Partial<{
  store: ReturnType<typeof createInterruptedTurnStore>;
  backend: ReturnType<typeof getBackend>;
  resume: typeof getResumeDataFromBackend;
  canRecover: typeof canRecoverConversation;
  acquireClaim: (
    runtime: ConversationRuntime,
    onLost?: () => void,
  ) => RecoveryAuthority | null | Promise<RecoveryAuthority | null>;
  processTurn: typeof handleIncomingMessage;
  setCwd: typeof setConversationWorkingDirectory;
  teleportStatus: typeof getTeleportStatus;
  terminalStore: ReturnType<typeof createTurnFinishedStore>;
  retryDelayMs: number;
  scheduleRetry: ScheduleRecoveryRetry;
}>;

export type RecordedSync = {
  connection: ListenerConnectionState;
  generation: string;
  externalTools?: InlineExternalTools;
  replayReady: Promise<boolean>;
};

export type RecordedRecovery = {
  sync?: RecordedSync;
  listener: ListenerRuntime;
  deps: RecoveryDependencies;
  runtime: ConversationRuntime;
  store: ReturnType<typeof createInterruptedTurnStore>;
  terminalStore: ReturnType<typeof createTurnFinishedStore>;
  record: InterruptedTurnRecord;
  recoveryRecord: InterruptedTurnRecord;
  recoveryOwner: symbol;
  runningCompletion: InterruptedTurnRecord["recoveryClaimCompletion"];
  recoverySnapshot: ReturnType<
    RecordedRecovery["store"]["readRecoverySnapshot"]
  >;
  terminalAuthority: { revisionToken: string; lineageId: string } | undefined;
  unchanged: () => boolean;
  scopeCurrent: () => boolean;
  retry: () => void;
  terminal: () => void;
  attempt: { claim?: RecoveryAuthority | null; detached?: boolean };
};
export async function completeRecordedClaim(
  context: RecordedRecovery,
  claim: RecoveryAuthority,
) {
  const gate = pendingTurnCommit(context.store.journal?.state, context.runtime);
  if (gate) await gate;
  return claim.owned && claim.complete();
}

export function retireRecordedClaim(
  context: RecordedRecovery,
  lineageId: string,
  pendingRevision: string,
) {
  const result = retireAcknowledgedRecoveryClaim(context.store, {
    agentId: context.record.agentId,
    conversationId: context.record.conversationId,
    lineageId,
    pendingRevision,
  });
  if (result === "removed" || result === "preserved") {
    if (result === "preserved" && context.sync)
      context.listener.scheduleRecordedRecovery?.(context.runtime);
    context.attempt.claim = undefined;
    context.terminal();
  }
  return result;
}
