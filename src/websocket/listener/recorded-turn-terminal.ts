import { createHash } from "node:crypto";
import { retireMcpOriginatorTokenOnTerminal } from "@/agent/mcp-originator-tokens";
import type { StopReasonType } from "@/types/protocol_v2";
import { planRetirements } from "@/websocket/listener/state/journal-retirement";
import { promotePreparedInputTerminals } from "./conversation-runtime";
import {
  dispositionKey,
  durableTransaction,
  getLedger,
  syncMemoryFromDurable,
  teleportInputIdentity,
} from "./input-disposition";
import {
  hasCompletedInputTerminalAuthority,
  hasCompletedInputTerminalRevision,
} from "./input-terminal-evidence";
import {
  hasPreparedInputTerminalAuthority,
  hasPreparedInputTerminalRevision,
  loadPreparedInputTerminals,
  prepareInputTerminal,
} from "./input-terminal-journal";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";
import {
  type createTurnFinishedStore,
  getTurnFinishedOwner,
  prepareTurnFinished,
} from "./turn-finished-replay";
import type { ConversationRuntime, ListenerRuntime } from "./types";

export function hasRecordedTerminalEvidence(
  listener: ListenerRuntime,
  terminalStore: ReturnType<typeof createTurnFinishedStore>,
  params: {
    agentId: string;
    conversationId: string;
    runtimeKey: string;
    identities: InterruptedTurnRecord["durableInputIdentities"];
    revision: string;
    authorityRevision?: string;
    recoveryLineageId?: string;
  },
): boolean {
  const authority =
    params.recoveryLineageId && params.authorityRevision
      ? {
          interruptedRevision: params.revision,
          authorityRevision: params.authorityRevision,
          recoveryLineageId: params.recoveryLineageId,
        }
      : undefined;
  return (
    (authority
      ? hasCompletedInputTerminalAuthority(
          listener,
          params.runtimeKey,
          params.identities ?? [],
          authority,
        )
      : hasCompletedInputTerminalRevision(
          listener,
          params.runtimeKey,
          params.identities ?? [],
          params.revision,
        )) ||
    terminalStore
      .read(params.agentId, params.conversationId)
      ?.terminals.some(
        (terminal) =>
          terminal.owner.interruptedRevision === params.revision &&
          (authority
            ? terminal.owner.recoveryLineageId ===
                authority.recoveryLineageId &&
              terminal.owner.interruptedAuthorityRevision ===
                authority.authorityRevision
            : terminal.owner.recoveryLineageId === undefined),
      ) === true
  );
}

export function hasCompletedTeleportInput(
  listener: ListenerRuntime,
  runtimeKey: string,
  teleportId: string,
): boolean {
  const ledger = getLedger(listener);
  const key = dispositionKey(runtimeKey, teleportInputIdentity(teleportId));
  const matches = () => {
    const entry = ledger.entries.get(key);
    return entry?.replayCompleted === true && entry.queuedInput === undefined;
  };
  if (!ledger.persistentPath) return matches();
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return { result: matches(), changed: false };
    },
    runtimeKey,
  );
}

export function prepareRecordedInputTerminal(
  listener: ListenerRuntime,
  terminalStore: ReturnType<typeof createTurnFinishedStore>,
  runtime: ConversationRuntime,
  record: InterruptedTurnRecord,
  runId: string | null,
  stopReason: StopReasonType = "end_turn",
  authority?: { revisionToken: string; lineageId: string },
): boolean {
  const identities = record.durableInputIdentities ?? [];
  if (!record.revision) return true;
  const scope = {
    agentId: record.agentId,
    conversationId: record.conversationId,
  };
  const terminalAuthority =
    record.teleport?.terminalAuthority ??
    (authority
      ? {
          interruptedRevision: record.revision,
          authorityRevision: authority.revisionToken,
          recoveryLineageId: authority.lineageId,
        }
      : undefined);
  const suppressTeleportConsumers =
    record.teleport?.activeTurn === true && record.teleport.ready === false;
  const proofRevision =
    terminalAuthority?.interruptedRevision || record.revision;
  const existingPrepared = loadPreparedInputTerminals(
    listener,
    runtime.key,
  ).find(
    (prepared) =>
      prepared.scope.agentId === scope.agentId &&
      prepared.scope.conversationId === scope.conversationId &&
      prepared.owner.interruptedRevision === proofRevision &&
      (terminalAuthority
        ? prepared.owner.recoveryLineageId ===
            terminalAuthority.recoveryLineageId &&
          prepared.owner.interruptedAuthorityRevision ===
            terminalAuthority.authorityRevision
        : prepared.owner.recoveryLineageId === undefined),
  );
  const terminalDigest = createHash("sha256")
    .update(
      JSON.stringify([
        "recorded-turn-terminal-v1",
        record.agentId,
        record.conversationId,
        proofRevision,
        terminalAuthority?.recoveryLineageId ?? null,
        terminalAuthority?.authorityRevision ?? null,
      ]),
    )
    .digest("hex");
  const terminalIdentity =
    terminalAuthority?.terminalIdentity ?? `recorded:${terminalDigest}`;
  let existingPersisted:
    | NonNullable<ReturnType<typeof terminalStore.read>>["terminals"][number]
    | undefined;
  if (!identities.length) {
    try {
      existingPersisted = terminalStore
        .readOrThrow(scope.agentId, scope.conversationId)
        ?.terminals.find(
          (terminal) => terminal.owner.terminalIdentity === terminalIdentity,
        );
    } catch {
      return false;
    }
  }
  if (
    terminalAuthority
      ? hasCompletedInputTerminalAuthority(
          listener,
          runtime.key,
          identities,
          terminalAuthority,
        )
      : hasCompletedInputTerminalRevision(
          listener,
          runtime.key,
          identities,
          proofRevision,
        )
  ) {
    return true;
  }
  const eligibleConnections = [
    ...(listener.connectionIdsByRuntimeKey.get(runtime.key) ?? []),
  ]
    .map((id) => listener.connections.get(id))
    .filter((connection) => connection !== undefined)
    .filter((connection) => connection.initialized)
    .sort((left, right) => left.id.localeCompare(right.id));
  const activeConnection = runtime.activeConnectionId
    ? listener.connections.get(runtime.activeConnectionId)
    : undefined;
  const ownerConnection =
    activeConnection?.initialized &&
    activeConnection.subscriptions.has(runtime.key)
      ? activeConnection
      : eligibleConnections.find(
          (connection) => connection.options.connectionIdCanResume !== false,
        );
  const persistedEvidence = existingPrepared ?? existingPersisted;
  const owner = persistedEvidence
    ? { ...persistedEvidence.owner }
    : getTurnFinishedOwner(runtime, proofRevision);
  if (!persistedEvidence) {
    if (terminalAuthority) {
      owner.recoveryLineageId = terminalAuthority.recoveryLineageId;
      owner.interruptedAuthorityRevision = terminalAuthority.authorityRevision;
    }
    owner.connectionId = ownerConnection?.id ?? null;
    owner.canRotate = ownerConnection?.options.connectionIdCanResume === false;
    owner.lineageId = ownerConnection?.startupOwner.lineageId ?? null;
    owner.terminalIdentity = terminalIdentity;
  }
  const message = persistedEvidence?.message ?? {
    type: "turn_finished" as const,
    routing_contexts: record.routingContexts ?? [],
    turn_id: `turn-recovered-complete-${owner.terminalIdentity?.replace(
      /^recorded:/,
      "",
    )}`,
    stop_reason: stopReason,
    ...(!suppressTeleportConsumers && record.terminalConsumerIds?.length
      ? { terminal_consumer_ids: [...new Set(record.terminalConsumerIds)] }
      : {}),
    ...(runId ? { run_id: runId } : {}),
  };
  const state = listener.acceptedInputDispositionLedger?.journal?.store;
  const origins = new Set(record.mcpOriginatorIds ?? []);
  for (const identity of identities) {
    const origin = listener.acceptedInputDispositionLedger.entries.get(
      dispositionKey(runtime.key, identity),
    )?.queuedInput?.incoming.mcpOriginatorSuperRunId;
    if (origin) origins.add(origin);
  }
  const retirement = planRetirements(state, runtime.key, origins, "terminal");
  function publish() {
    for (const origin of origins)
      void retireMcpOriginatorTokenOnTerminal(origin);
  }
  if (!identities.length) {
    if (
      !retirement &&
      !message.terminal_consumer_ids?.length &&
      !suppressTeleportConsumers
    )
      return true;
    if (owner.connectionId === null) owner.canRotate = true;
    const saved =
      prepareTurnFinished(
        runtime,
        message,
        terminalStore,
        owner,
        true,
        retirement,
      ).kind === "durable";
    if (saved) publish();
    return saved;
  }
  if (
    !prepareInputTerminal(
      runtime,
      identities,
      {
        scope,
        message,
        owner,
        ...(suppressTeleportConsumers
          ? { suppressConsumerPublication: true }
          : {}),
      },
      { companion: retirement },
    )
  ) {
    return false;
  }
  publish();
  promotePreparedInputTerminals(listener, terminalStore, scope);
  return terminalAuthority
    ? !hasPreparedInputTerminalAuthority(listener, scope, terminalAuthority)
    : !hasPreparedInputTerminalRevision(listener, scope, proofRevision);
}
