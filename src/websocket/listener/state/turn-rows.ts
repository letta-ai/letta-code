import type { TurnFinishedMessage } from "@/types/protocol_v2";
import type { InterruptedTurnMainSnapshot } from "@/websocket/listener/interrupted-turn-input-ownership";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import type { RecoveryLineageSidecar } from "@/websocket/listener/recovery-lineage-sidecar";
import type { JournalCompanion } from "@/websocket/listener/state/turn-input-header";

export interface TurnRowReader {
  main(): InterruptedTurnRecord | null;
  mainOrThrow(): InterruptedTurnRecord | null;
  mainExists(): boolean;
  sidecar(
    agentId: string,
    conversationId: string,
    lineageId: string,
  ): RecoveryLineageSidecar | null;
}

export interface TurnRows extends TurnRowReader {
  putMain(record: InterruptedTurnRecord): void;
  removeMain(options?: { tolerateMissing?: boolean }): void;
  putSidecar(sidecar: RecoveryLineageSidecar): void;
  removeSidecar(sidecar: RecoveryLineageSidecar): void;
}

export interface TurnRowStore {
  prepare(): void;
  reader(agentId: string, conversationId: string): TurnRowReader;
  transact<T>(
    agentId: string,
    conversationId: string,
    rule: (rows: TurnRows) => T,
  ): T;
  mains(): InterruptedTurnMainSnapshot;
  sidecars(): RecoveryLineageSidecar[];
}

export type ReplayableTurnFinished = Omit<
  TurnFinishedMessage,
  "runtime" | "event_seq" | "emitted_at" | "idempotency_key"
>;

export type TurnFinishedOwner = {
  connectionId: string | null;
  canRotate: boolean;
  lineageId: string | null;
  terminalIdentity?: string;
  interruptedRevision?: string;
  recoveryLineageId?: string;
  interruptedAuthorityRevision?: string;
  preparationSequence?: number;
};

type DeliveryClaim = {
  token: string;
  pid: number;
  connectionId: string;
  claimedAt: number;
};

export type PersistedTurnFinished = {
  id: string;
  createdAt: number;
  message: ReplayableTurnFinished;
  owner: TurnFinishedOwner;
  requiredConsumerIds: string[];
  acknowledgedConsumerIds: string[];
  claim?: DeliveryClaim;
};

export type PersistedTurnFinishedRecord = {
  agentId: string | null;
  conversationId: string;
  terminals: PersistedTurnFinished[];
};

export interface TerminalRowReader {
  get(): PersistedTurnFinishedRecord | null;
}

export interface TerminalRows extends TerminalRowReader {
  set(record: PersistedTurnFinishedRecord): void;
  clear(): void;
}

export interface TerminalRowStore {
  reader(agentId: string | null, conversationId: string): TerminalRowReader;
  transact<T>(
    agentId: string | null,
    conversationId: string,
    rule: (rows: TerminalRows) => T,
    companion?: JournalCompanion,
  ): T;
}
