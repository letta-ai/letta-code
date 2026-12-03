import { randomUUID } from "node:crypto";
import type {
  PersistedTurnFinished,
  PersistedTurnFinishedRecord,
  ReplayableTurnFinished,
  TerminalRows,
  TurnFinishedOwner,
} from "./state/turn-rows";

export class TurnFinishedCapacityError extends Error {
  constructor() {
    super("Pending turn-finished durability capacity exceeded");
    this.name = "TurnFinishedCapacityError";
  }
}

const MAX_PENDING_TERMINALS_PER_CONVERSATION = 64;
const DELIVERY_CLAIM_MS = 30_000;
export const TURN_FINISHED_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;

export function isRetainedTerminal(
  terminal: PersistedTurnFinished,
  now: number,
): boolean {
  return now - terminal.createdAt < TURN_FINISHED_REPLAY_TTL_MS;
}

export function hasOnlyRetainedTerminals(
  record: PersistedTurnFinishedRecord,
  now: number,
): boolean {
  return record.terminals.every((terminal) =>
    isRetainedTerminal(terminal, now),
  );
}

export function pruneExpiredTerminals(
  rows: TerminalRows,
): PersistedTurnFinishedRecord | null {
  const record = rows.get();
  if (!record) return null;
  const now = Date.now();
  const retained = record.terminals.filter((terminal) =>
    isRetainedTerminal(terminal, now),
  );
  if (retained.length === record.terminals.length) return record;
  record.terminals = retained;
  if (retained.length === 0) rows.clear();
  else rows.set(record);
  return retained.length === 0 ? null : record;
}

export function putTerminal(
  rows: TerminalRows,
  agentId: string | null,
  conversationId: string,
  message: ReplayableTurnFinished,
  owner: TurnFinishedOwner,
): PersistedTurnFinished {
  const record = pruneExpiredTerminals(rows) ?? {
    agentId,
    conversationId,
    terminals: [],
  };
  const existing = record.terminals.find((terminal) =>
    owner.terminalIdentity
      ? terminal.owner.terminalIdentity === owner.terminalIdentity
      : terminal.owner.terminalIdentity === undefined &&
        terminal.message.turn_id === message.turn_id,
  );
  if (existing) {
    const { preparationSequence: existingSequence, ...existingOwner } =
      existing.owner;
    const { preparationSequence, ...candidateOwner } = owner;
    if (
      JSON.stringify(existing.message) !== JSON.stringify(message) ||
      JSON.stringify(existingOwner) !== JSON.stringify(candidateOwner) ||
      (existingSequence !== undefined &&
        existingSequence !== preparationSequence)
    ) {
      throw new Error("Turn-finished identity collision");
    }
    if (existingSequence === undefined && preparationSequence !== undefined) {
      existing.owner = { ...existing.owner, preparationSequence };
      rows.set(record);
    }
    return existing;
  }
  if (record.terminals.length >= MAX_PENDING_TERMINALS_PER_CONVERSATION) {
    if (owner.connectionId === null) {
      const oldestProcessTerminal = record.terminals.findIndex(
        (terminal) => terminal.owner.connectionId === null,
      );
      if (oldestProcessTerminal >= 0) {
        record.terminals.splice(oldestProcessTerminal, 1);
      } else {
        throw new TurnFinishedCapacityError();
      }
    } else {
      throw new TurnFinishedCapacityError();
    }
  }
  const terminal: PersistedTurnFinished = {
    id: `turn_finished:${randomUUID()}`,
    createdAt: Date.now(),
    message,
    owner,
    requiredConsumerIds: [...new Set(message.terminal_consumer_ids ?? [])],
    acknowledgedConsumerIds: [],
  };
  record.terminals.push(terminal);
  rows.set(record);
  return terminal;
}

export function claimTerminal(
  rows: TerminalRows,
  id: string,
  connectionId: string,
  claimantToken: string,
): PersistedTurnFinished | null {
  const record = pruneExpiredTerminals(rows);
  const terminal = record?.terminals.find((candidate) => candidate.id === id);
  if (!record || !terminal) return null;
  const claim = terminal.claim;
  if (claim && Date.now() - claim.claimedAt < DELIVERY_CLAIM_MS) {
    return null;
  }
  terminal.claim = {
    token: claimantToken,
    pid: process.pid,
    connectionId,
    claimedAt: Date.now(),
  };
  rows.set(record);
  return terminal;
}

export function releaseTerminalClaim(
  rows: TerminalRows,
  id: string,
  connectionId: string,
  claimantToken: string,
): void {
  const record = pruneExpiredTerminals(rows);
  const terminal = record?.terminals.find((candidate) => candidate.id === id);
  if (
    !record ||
    !terminal ||
    terminal.claim?.token !== claimantToken ||
    terminal.claim.connectionId !== connectionId
  ) {
    return;
  }
  delete terminal.claim;
  rows.set(record);
}

export function acknowledgeTerminal(
  rows: TerminalRows,
  id: string,
  connectionId: string,
  consumerId: string,
): boolean {
  const record = pruneExpiredTerminals(rows);
  if (!record) return false;
  const terminal = record.terminals.find((candidate) => candidate.id === id);
  if (
    !terminal ||
    terminal.claim?.connectionId !== connectionId ||
    !terminal.requiredConsumerIds.includes(consumerId)
  ) {
    return false;
  }
  if (!terminal.acknowledgedConsumerIds.includes(consumerId)) {
    terminal.acknowledgedConsumerIds.push(consumerId);
  }
  if (
    terminal.requiredConsumerIds.some(
      (required) => !terminal.acknowledgedConsumerIds.includes(required),
    )
  ) {
    rows.set(record);
    return true;
  }
  record.terminals = record.terminals.filter(
    (candidate) => candidate.id !== id,
  );
  if (record.terminals.length === 0) {
    rows.clear();
  } else {
    rows.set(record);
  }
  return true;
}

export function removeTerminal(rows: TerminalRows, id: string): void {
  const record = pruneExpiredTerminals(rows);
  if (!record) return;
  record.terminals = record.terminals.filter((terminal) => terminal.id !== id);
  if (record.terminals.length === 0) {
    rows.clear();
  } else {
    rows.set(record);
  }
}
