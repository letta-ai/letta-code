import type { ApprovalResult } from "@/agent/approval-execution";
import type { TurnRecoveryOwner } from "@/types/input-command";
import type { TeleportContinuation } from "@/types/protocol_v2";
import type { InputIdentity, InterruptedTerminalAuthority } from "./types";

export interface PendingTurnSend {
  phase: "prepared" | "dispatching";
  otid: string;
  identities: InputIdentity[];
  predecessor?: {
    durableInputIdentities?: InputIdentity[];
    terminalConsumerIds?: string[];
    mcpOriginatorIds?: string[];
    actingUserId?: string;
  };
}

export interface InterruptedTurnRecord {
  recoveryOwner?: TurnRecoveryOwner;
  pendingSend?: PendingTurnSend;
  mcpOriginatorIds?: string[];
  revision?: string;
  teleportId?: string;
  teleport?: {
    teleportId: string;
    connectionId: string;
    connectionGeneration?: string;
    activeTurn: boolean;
    continuation?: TeleportContinuation;
    ready: boolean;
    intentRevision?: string;
    committedRevision?: string;
    terminalAuthority?: InterruptedTerminalAuthority;
    preserveSuccessorWork?: boolean;
    readyRevision?: string;
  };
  actingUserId?: string;
  recoveryClaimCompletion?: {
    lineageId: string;
    state: "running" | "pending";
    effectRevision?: string;
    effectRecoveryOwner?: TurnRecoveryOwner;
    effectInputIdentities?: InputIdentity[];
    effectToolCallIds?: string[];
    effectRunId?: string | null;
    effectRequestOtid?: string;
    effectMcpOriginatorIds?: string[];
    effectPendingSend?: PendingTurnSend;
    effectWorkingDirectory?: string;
    effectActingUserId?: string | null;
    effectResults?: ApprovalResult[];
    effectUnstartedToolCallIds?: string[];
    effectTerminalConsumerIds?: string[];
    effectTeleport?: InterruptedTurnRecord["teleport"];
    independentSuccessor?: boolean;
  };
  agentId: string;
  conversationId: string;
  runId: string | null;
  toolCallIds: string[];
  unstartedToolCallIds?: string[];
  results: ApprovalResult[];
  settledRecoveryEffects?: Array<{
    lineageId: string;
    result: ApprovalResult;
  }>;
  firstSendOtids?: string[];
  requestOtid: string;
  workingDirectory: string;
  durableInputIdentities?: InputIdentity[];
  terminalConsumerIds?: string[];
}
