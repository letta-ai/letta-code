import { debugWarn } from "@/utils/debug";
import { turnJournalAt } from "@/websocket/listener/state/journal-turn-store";
import { defaultInterruptedTurnDirectory } from "@/websocket/listener/state/turn-directories";
import { pendingTurnCommit } from "@/websocket/listener/state/turn-scope";
import { getInputExternalTools } from "./external-tools";
import {
  hasCompletedInputTerminalAuthority,
  hasCompletedInputTerminalRevision,
} from "./input-terminal-evidence";
import {
  hasPreparedInputTerminalAuthority,
  hasPreparedInputTerminalRevision,
} from "./input-terminal-journal";
import {
  createInterruptedTurnStore,
  type InterruptedTurnRecord,
  recordListenerWork,
} from "./interrupted-turn-record";
import {
  createTurnFinishedStore,
  isInterruptedTerminalAuthorityCurrent,
} from "./turn-finished-replay";
import type { TurnFinishTransition } from "./turn-lifecycle";
import type {
  ConversationRuntime,
  DurablePreparedInputTerminal,
  ListenerConnectionState,
  ListenerRuntime,
  PendingTeleport,
} from "./types";

export class TeleportTerminalConsumerRaceError extends Error {}

export class TeleportIntentUnavailableError extends Error {}

export class TeleportTerminalPreparedError extends Error {
  constructor(readonly terminalCause: unknown) {
    super("Teleport terminal is durable and awaiting recovery");
  }
}

export function terminalConsumersMatch(
  terminal: DurablePreparedInputTerminal,
  expected: readonly string[],
): boolean {
  const actual = terminal.message.terminal_consumer_ids ?? [];
  const expectedSet = new Set(expected);
  return (
    actual.length === expectedSet.size &&
    actual.every((consumerId) => expectedSet.has(consumerId))
  );
}

type TeleportTerminalProof = "present" | "absent" | "ambiguous";

function classifyTeleportTerminal(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  record: InterruptedTurnRecord,
  revision: string | undefined,
): TeleportTerminalProof {
  if (!revision) return "absent";
  try {
    const scope = {
      agentId: pending.agentId,
      conversationId: pending.conversationId,
    };
    const authority = record.teleport?.terminalAuthority;
    if (authority) {
      const status = isInterruptedTerminalAuthorityCurrent(runtime, authority);
      if (status === "unknown") return "ambiguous";
      if (status === "stale") return "absent";
    }
    if (
      authority
        ? hasPreparedInputTerminalAuthority(runtime.listener, scope, authority)
        : hasPreparedInputTerminalRevision(runtime.listener, scope, revision)
    ) {
      return "present";
    }
    const identities = record.durableInputIdentities ?? [];
    if (
      authority
        ? hasCompletedInputTerminalAuthority(
            runtime.listener,
            runtime.key,
            identities,
            authority,
          )
        : hasCompletedInputTerminalRevision(
            runtime.listener,
            runtime.key,
            identities,
            revision,
          )
    ) {
      return "present";
    }
    const terminals = createTurnFinishedStore().readOrThrow(
      pending.agentId,
      pending.conversationId,
    );
    return terminals?.terminals.some((terminal) =>
      authority
        ? terminal.owner.interruptedRevision ===
            authority.interruptedRevision &&
          (terminal.owner.interruptedAuthorityRevision ??
            terminal.owner.interruptedRevision) ===
            authority.authorityRevision &&
          terminal.owner.recoveryLineageId === authority.recoveryLineageId &&
          terminal.owner.terminalIdentity === authority.terminalIdentity
        : terminal.owner.interruptedRevision === revision,
    )
      ? "present"
      : "absent";
  } catch {
    return "ambiguous";
  }
}

export function hasDurableTeleportTerminal(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  revision: string,
): boolean {
  try {
    const record = createInterruptedTurnStore().readOrThrow(
      pending.agentId,
      pending.conversationId,
    );
    return record
      ? classifyTeleportTerminal(runtime, pending, record, revision) !==
          "absent"
      : false;
  } catch {
    return true;
  }
}

export function retainDurableTeleportTerminal(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  revision?: string,
  error?: unknown,
): boolean {
  if (
    !(error instanceof TeleportTerminalPreparedError) &&
    (!revision || !hasDurableTeleportTerminal(runtime, pending, revision))
  ) {
    return false;
  }
  runtime.listener.scheduleRecordedRecovery?.(runtime);
  return true;
}

export function teleportReadyDeliveryGate(
  listener: ListenerRuntime,
  pending: PendingTeleport,
  connection: ListenerConnectionState,
  success: boolean,
) {
  const state = listener.acceptedInputDispositionLedger?.journal?.store;
  if (!state) return {};
  const { agentId, conversationId, teleportId, connectionId } = pending;
  const store = createInterruptedTurnStore();
  function readIntent() {
    const main = store.read(agentId, conversationId);
    if (main?.teleport?.teleportId === teleportId) return main.teleport;
    const marker = main?.recoveryClaimCompletion;
    if (!marker?.independentSuccessor) return undefined;
    const intent = store.readRecoveryView(
      agentId,
      conversationId,
      marker.lineageId,
    )?.teleport;
    return intent?.teleportId === teleportId ? intent : undefined;
  }
  const proof = success ? readIntent() : undefined;
  return {
    ready: pendingTurnCommit(state, pending),
    claim() {
      state.assertReadable();
      if (
        listener.connections.get(connectionId) !== connection ||
        connection.cancellation.signal.aborted ||
        pending.connectionId !== connectionId
      )
        return false;
      if (!success) return true;
      const current = readIntent();
      return (
        !!proof?.ready &&
        current?.ready === true &&
        current.readyRevision === proof.readyRevision &&
        current.committedRevision === proof.committedRevision
      );
    },
  };
}

export function retireTeleportTerminalProof(
  record: InterruptedTurnRecord,
  committedRevision: string | undefined,
): void {
  if (!committedRevision) return;
  const store = createTurnFinishedStore();
  const proof = store
    .read(record.agentId, record.conversationId)
    ?.terminals.find(
      (terminal) =>
        terminal.requiredConsumerIds.length === 0 &&
        terminal.owner.interruptedRevision === committedRevision,
    );
  if (!proof) return;
  const journal = turnJournalAt(defaultInterruptedTurnDirectory());
  const gate = pendingTurnCommit(journal?.state, record);
  const retire = () => {
    if (journal) {
      journal.state.assertReadable();
      const rows = journal.turns.reader(record.agentId, record.conversationId);
      const current = rows.main();
      const marker = current?.recoveryClaimCompletion;
      const ready = [
        current?.teleport,
        marker?.independentSuccessor
          ? rows.sidecar(
              record.agentId,
              record.conversationId,
              marker.lineageId,
            )?.teleport
          : undefined,
      ];
      if (
        !ready.some(
          (intent) =>
            intent?.ready &&
            intent.teleportId === record.teleport?.teleportId &&
            intent.committedRevision === committedRevision,
        )
      )
        return;
    }
    store.remove(record.agentId, record.conversationId, proof.id);
  };
  if (gate)
    void gate
      .then(retire)
      .catch((error) =>
        debugWarn("recovery", "Retaining teleport terminal proof", error),
      );
  else retire();
}

export function classifyPersistedTeleportTerminal(
  runtime: ConversationRuntime,
  record: InterruptedTurnRecord,
): TeleportTerminalProof {
  const pending: PendingTeleport = {
    teleportId: record.teleport?.teleportId ?? "",
    connectionId: record.teleport?.connectionId ?? "",
    agentId: record.agentId,
    conversationId: record.conversationId,
    requestedAt: 0,
    drainAcceptedInputs: false,
    activeTurn: record.teleport?.activeTurn ?? false,
  };
  const proof = classifyTeleportTerminal(
    runtime,
    pending,
    record,
    record.teleport?.committedRevision ??
      record.teleport?.intentRevision ??
      record.revision,
  );
  if (proof === "ambiguous")
    runtime.listener.scheduleRecordedRecovery?.(runtime);
  return proof;
}

export function persistSuccessorTeleportReady(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  record: InterruptedTurnRecord,
  committedRevision: string,
): InterruptedTurnRecord | undefined {
  if (
    record.teleport?.teleportId !== pending.teleportId ||
    classifyTeleportTerminal(runtime, pending, record, committedRevision) !==
      "present"
  ) {
    runtime.listener.scheduleRecordedRecovery?.(runtime);
    return undefined;
  }
  try {
    const store = createInterruptedTurnStore();
    const readyRecord = {
      ...record,
      teleport: {
        ...record.teleport,
        ready: true,
        committedRevision,
        preserveSuccessorWork: true,
      },
    };
    const authority = record.teleport.terminalAuthority;
    return authority?.recoveryLineageId
      ? (store.writeWithRecoveryAuthority({
          record: readyRecord,
          expectedRevision: record.revision ?? "",
          lineageId: authority.recoveryLineageId,
          expectedAuthorityRevision: authority.authorityRevision,
        }) ?? undefined)
      : store.write(readyRecord, record.revision);
  } catch {
    runtime.listener.scheduleRecordedRecovery?.(runtime);
    return undefined;
  }
}

export function journalTeleportIntent(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  expectedRevision?: string,
  terminal?: DurablePreparedInputTerminal,
): string | undefined {
  const sidecarAuthority =
    terminal?.owner.recoveryLineageId &&
    terminal.owner.interruptedAuthorityRevision &&
    terminal.owner.interruptedAuthorityRevision !==
      terminal.owner.interruptedRevision;
  return recordListenerWork(
    runtime,
    {
      teleport: {
        teleportId: pending.teleportId,
        connectionId: pending.connectionId,
        connectionGeneration:
          runtime.listener.connectionGeneration ?? undefined,
        activeTurn: pending.activeTurn,
        continuation: pending.continuation,
        ...(terminal
          ? {
              terminalAuthority: {
                interruptedRevision: "",
                authorityRevision: sidecarAuthority
                  ? (terminal.owner.interruptedAuthorityRevision ?? "")
                  : "",
                ...(terminal.owner.recoveryLineageId
                  ? {
                      recoveryLineageId: terminal.owner.recoveryLineageId,
                      ...(sidecarAuthority
                        ? {
                            recoveryAuthorityBaseRevision:
                              terminal.owner.interruptedRevision,
                          }
                        : {}),
                    }
                  : {}),
                ...(terminal.owner.terminalIdentity
                  ? { terminalIdentity: terminal.owner.terminalIdentity }
                  : {}),
                ...(terminal.owner.preparationSequence !== undefined
                  ? {
                      preparationSequence: terminal.owner.preparationSequence,
                    }
                  : {}),
              },
            }
          : {}),
        ready: false,
      },
    },
    "after_tool_execution",
    expectedRevision,
  );
}

export function journalTeleportIntentWithTerminalConsumers(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  terminal: DurablePreparedInputTerminal,
  expectedRevision?: string,
): string | undefined {
  const consumers = terminal.message.terminal_consumer_ids;
  const contexts = terminal.message.routing_contexts;
  const tools = getInputExternalTools(runtime.listener, {
    agent_id: pending.agentId,
    conversation_id: pending.conversationId,
  });
  pending.continuation = {
    ...(contexts?.length ? { routing_contexts: contexts } : {}),
    ...(tools && { external_tools: tools }),
    ...(runtime.inputRuntimeSettings && {
      runtime_settings: runtime.inputRuntimeSettings,
    }),
    approvals: pending.continuation?.approvals ?? [],
    ...(consumers?.length
      ? { terminal_consumer_ids: [...new Set(consumers)] }
      : {}),
  };
  return journalTeleportIntent(runtime, pending, expectedRevision, terminal);
}

type TerminalTransferCommit = (options: {
  stopReason: import("@/types/protocol_v2").StopReasonType;
  agentId: string;
  conversationId: string;
  persistTerminalWithoutConsumers?: boolean;
  expectedInterruptedRevision?: string;
  teleportHandoff?: boolean;
  onBeforePrepareInputTerminal?: (
    terminal: DurablePreparedInputTerminal,
  ) => string | false | undefined;
  validatePreparedInputTerminal?: (
    terminal: DurablePreparedInputTerminal,
  ) => boolean;
}) => TurnFinishTransition;

export function commitActiveTeleportTerminalTransfer(params: {
  runtime: ConversationRuntime;
  pending: PendingTeleport;
  commit: TerminalTransferCommit;
  stopReason: import("@/types/protocol_v2").StopReasonType;
  expectedInterruptedRevision?: string;
  onUnavailable: (revision?: string) => string | undefined;
}): { transition: TurnFinishTransition; revision?: string; fallback?: true } {
  const fallback = () => {
    const fallbackRevision =
      params.onUnavailable(revision) ?? params.expectedInterruptedRevision;
    return {
      fallback: true as const,
      transition: params.commit({
        stopReason: params.stopReason,
        agentId: params.pending.agentId,
        conversationId: params.pending.conversationId,
        expectedInterruptedRevision: fallbackRevision,
      }),
    };
  };
  let revision: string | undefined;
  for (let attempt = 0; attempt <= 64; attempt += 1) {
    try {
      const transition = params.commit({
        stopReason: params.stopReason,
        agentId: params.pending.agentId,
        conversationId: params.pending.conversationId,
        persistTerminalWithoutConsumers: true,
        expectedInterruptedRevision:
          revision ?? params.expectedInterruptedRevision,
        teleportHandoff: true,
        onBeforePrepareInputTerminal: (terminal) => {
          revision = journalTeleportIntentWithTerminalConsumers(
            params.runtime,
            params.pending,
            terminal,
            revision ?? params.expectedInterruptedRevision,
          );
          return revision ?? false;
        },
        validatePreparedInputTerminal: (terminal) =>
          terminalConsumersMatch(
            terminal,
            params.pending.continuation?.terminal_consumer_ids ?? [],
          ),
      });
      if (!revision) return fallback();
      return { transition, revision };
    } catch (error) {
      if (error instanceof TeleportIntentUnavailableError) {
        return fallback();
      }
      if (error instanceof TeleportTerminalConsumerRaceError && attempt < 64) {
        continue;
      }
      if (error instanceof TeleportTerminalConsumerRaceError) return fallback();
      if (
        revision &&
        hasDurableTeleportTerminal(params.runtime, params.pending, revision)
      ) {
        throw new TeleportTerminalPreparedError(error);
      }
      params.onUnavailable(revision);
      throw error;
    }
  }
  return fallback();
}
