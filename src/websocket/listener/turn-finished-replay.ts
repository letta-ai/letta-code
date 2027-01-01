import { defaultTurnFinishedDirectory } from "@/websocket/listener/state/turn-directories";
import type { JournalCompanion } from "@/websocket/listener/state/turn-input-header";
import { pendingTurnCommit } from "@/websocket/listener/state/turn-scope";

export { defaultTurnFinishedDirectory } from "@/websocket/listener/state/turn-directories";

import { randomUUID } from "node:crypto";
import type { Dir } from "node:fs";
import { opendir } from "node:fs/promises";
import { debugWarn } from "@/utils/debug";
import {
  type JournalTurnStore,
  turnJournalAt,
} from "@/websocket/listener/state/journal-turn-store";
import { toListenerConnection } from "./connection";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { emitProtocolV2Message } from "./protocol-outbound";
import { getConversationRuntimeKey } from "./runtime";
import {
  createLegacyTerminalFiles,
  decodeTurnFinishedScope,
} from "./state/legacy-turn-files";
import type {
  PersistedTurnFinished,
  PersistedTurnFinishedRecord,
  ReplayableTurnFinished,
  TurnFinishedOwner,
} from "./state/turn-rows";
import type { ListenerTransport } from "./transport";
import {
  acknowledgeTerminal,
  claimTerminal,
  hasOnlyRetainedTerminals,
  pruneExpiredTerminals,
  putTerminal,
  releaseTerminalClaim,
  removeTerminal,
} from "./turn-finished-rules";
import type {
  ConversationRuntime,
  InterruptedTerminalAuthority,
} from "./types";

export { encodeTurnFinishedScope } from "./state/legacy-turn-files";
export type {
  PersistedTurnFinished,
  PersistedTurnFinishedRecord,
  ReplayableTurnFinished,
  TurnFinishedOwner,
} from "./state/turn-rows";
export {
  TURN_FINISHED_REPLAY_TTL_MS,
  TurnFinishedCapacityError,
} from "./turn-finished-rules";

type TerminalAuthorityStore = Pick<
  ReturnType<typeof createInterruptedTurnStore>,
  "readRecoverySnapshot" | "readRetiredRecoveryAuthority"
>;

function terminalAuthorityStatus(
  runtime: ConversationRuntime,
  terminal: PersistedTurnFinished,
  terminals?: readonly PersistedTurnFinished[],
  interruptedStore: TerminalAuthorityStore = createInterruptedTurnStore(),
): "current" | "stale" | "unknown" {
  const { owner } = terminal;
  if (!owner.recoveryLineageId) return "current";
  if (
    !runtime.agentId ||
    !owner.interruptedRevision ||
    !owner.interruptedAuthorityRevision
  ) {
    return "unknown";
  }
  try {
    const snapshot = interruptedStore.readRecoverySnapshot(
      runtime.agentId,
      runtime.conversationId,
      owner.recoveryLineageId,
    );
    if (!snapshot) {
      const retired = interruptedStore.readRetiredRecoveryAuthority(
        runtime.agentId,
        runtime.conversationId,
        owner.recoveryLineageId,
      );
      if (!retired) return "unknown";
      if (retired.interruptedRevision !== owner.interruptedRevision)
        return "stale";
      if (retired.authorityRevision) {
        return retired.authorityRevision === owner.interruptedAuthorityRevision
          ? "current"
          : "stale";
      }
      if (!terminals) return "unknown";
      const legacyCandidates = terminals.filter(
        (candidate) =>
          candidate.owner.recoveryLineageId === owner.recoveryLineageId &&
          candidate.owner.interruptedRevision === owner.interruptedRevision,
      );
      const winner = legacyCandidates
        .toSorted(
          (left, right) =>
            (left.owner.preparationSequence ?? -1) -
              (right.owner.preparationSequence ?? -1) ||
            left.createdAt - right.createdAt ||
            left.id.localeCompare(right.id),
        )
        .at(-1);
      return winner?.id === terminal.id ? "current" : "stale";
    }
    if (
      snapshot.record.revision === owner.interruptedRevision &&
      snapshot.revisionToken === owner.interruptedAuthorityRevision
    ) {
      return "current";
    }
    const marker = snapshot.record.recoveryClaimCompletion;
    if (marker?.state !== "pending") return "stale";
    if (
      !marker.independentSuccessor &&
      marker.effectRevision === owner.interruptedRevision &&
      marker.effectRevision === owner.interruptedAuthorityRevision
    )
      return "current";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function isInterruptedTerminalAuthorityCurrent(
  runtime: ConversationRuntime,
  authority: InterruptedTerminalAuthority,
): "current" | "stale" | "unknown" {
  if (!authority.recoveryLineageId) return "current";
  if (!runtime.agentId) return "unknown";
  try {
    const store = createInterruptedTurnStore();
    const snapshot = store.readRecoverySnapshot(
      runtime.agentId,
      runtime.conversationId,
      authority.recoveryLineageId,
    );
    if (snapshot) {
      return snapshot.record.revision ===
        (authority.recoveryAuthorityBaseRevision ??
          authority.interruptedRevision) &&
        snapshot.revisionToken === authority.authorityRevision
        ? "current"
        : snapshot.record.recoveryClaimCompletion?.state === "pending"
          ? "unknown"
          : "stale";
    }
    const retired = store.readRetiredRecoveryAuthority(
      runtime.agentId,
      runtime.conversationId,
      authority.recoveryLineageId,
    );
    return retired?.interruptedRevision ===
      (authority.recoveryAuthorityBaseRevision ??
        authority.interruptedRevision) &&
      retired.authorityRevision === authority.authorityRevision
      ? "current"
      : retired
        ? "stale"
        : "unknown";
  } catch {
    return "unknown";
  }
}

const journalTerminals = new WeakMap<
  JournalTurnStore,
  ReturnType<typeof buildTurnFinishedStore>
>();
export function createTurnFinishedStore(
  directory = defaultTurnFinishedDirectory(),
  options: { lockAttempts?: number } = {},
) {
  const journal = turnJournalAt(directory);
  if (!journal) return buildTurnFinishedStore(directory, options);
  let store = journalTerminals.get(journal);
  if (!store) {
    store = buildTurnFinishedStore(directory, options, journal);
    journalTerminals.set(journal, store);
  }
  return store;
}
function buildTurnFinishedStore(
  directory = defaultTurnFinishedDirectory(),
  options: { lockAttempts?: number } = {},
  journal?: JournalTurnStore,
) {
  const claimantToken = randomUUID();
  const files =
    journal?.terminals ?? createLegacyTerminalFiles(directory, options);
  const readOrThrow = (
    agentId: string | null,
    conversationId: string,
  ): PersistedTurnFinishedRecord | null => {
    const record = files.reader(agentId, conversationId).get();
    const now = Date.now();
    if (!record || hasOnlyRetainedTerminals(record, now)) return record;
    return files.transact(agentId, conversationId, pruneExpiredTerminals);
  };
  const read = (
    agentId: string | null,
    conversationId: string,
  ): PersistedTurnFinishedRecord | null => {
    try {
      return readOrThrow(agentId, conversationId);
    } catch (error) {
      debugWarn("recovery", "Ignoring unreadable turn-finished record", error);
      return null;
    }
  };
  return {
    read,
    readOrThrow,
    put(
      agentId: string | null,
      conversationId: string,
      message: ReplayableTurnFinished,
      owner: TurnFinishedOwner = {
        connectionId: null,
        canRotate: false,
        lineageId: null,
      },
      companion?: JournalCompanion,
    ): PersistedTurnFinished {
      return files.transact(
        agentId,
        conversationId,
        (rows) => putTerminal(rows, agentId, conversationId, message, owner),
        companion,
      );
    },
    claim(
      agentId: string | null,
      conversationId: string,
      id: string,
      connectionId: string,
      token = claimantToken,
    ): PersistedTurnFinished | null {
      return files.transact(agentId, conversationId, (rows) =>
        claimTerminal(rows, id, connectionId, token),
      );
    },
    releaseClaim(
      agentId: string | null,
      conversationId: string,
      id: string,
      connectionId: string,
      token = claimantToken,
    ): void {
      files.transact(agentId, conversationId, (rows) =>
        releaseTerminalClaim(rows, id, connectionId, token),
      );
    },
    acknowledge(
      agentId: string | null,
      conversationId: string,
      id: string,
      connectionId: string,
      consumerId: string,
    ): boolean {
      return files.transact(agentId, conversationId, (rows) =>
        acknowledgeTerminal(rows, id, connectionId, consumerId),
      );
    },
    remove(agentId: string | null, conversationId: string, id: string): void {
      files.transact(agentId, conversationId, (rows) =>
        removeTerminal(rows, id),
      );
    },
  };
}

const replayInFlight = new WeakMap<object, Set<string>>();

export type PreparedTurnFinished =
  | {
      kind: "durable";
      store: ReturnType<typeof createTurnFinishedStore>;
      terminal: PersistedTurnFinished;
    }
  | { kind: "ephemeral" };

export async function sweepExpiredTurnFinished(
  directory = defaultTurnFinishedDirectory(),
  isCurrent = () => true,
): Promise<void> {
  const journal = turnJournalAt(directory);
  if (journal) return journal.state.pruneTerminals();
  let entries: Dir;
  try {
    entries = await opendir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const store = createTurnFinishedStore(directory, { lockAttempts: 1 });
  let visited = 0;
  for await (const entry of entries) {
    if (!isCurrent()) break;
    if (entry.isFile() && entry.name.endsWith(".json")) {
      const scope = decodeTurnFinishedScope(entry.name.slice(0, -5));
      if (scope) store.read(...scope);
    }
    if (++visited % 16 === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function getTurnFinishedOwner(
  runtime: ConversationRuntime,
  interruptedRevision?: string,
): TurnFinishedOwner {
  const connectionId = runtime.activeConnectionId;
  const connection = connectionId
    ? runtime.listener.connections.get(connectionId)
    : undefined;
  return {
    connectionId,
    canRotate: connection?.options.connectionIdCanResume === false,
    lineageId: connection?.startupOwner.lineageId ?? null,
    terminalIdentity: randomUUID(),
    ...(interruptedRevision ? { interruptedRevision } : {}),
  };
}

export function prepareTurnFinished(
  runtime: ConversationRuntime,
  message: ReplayableTurnFinished,
  providedStore?: ReturnType<typeof createTurnFinishedStore>,
  providedOwner?: TurnFinishedOwner,
  persistWithoutConsumers = false,
  companion?: JournalCompanion,
): PreparedTurnFinished {
  const owner = providedOwner ?? getTurnFinishedOwner(runtime);
  if (
    runtime.agentId === null ||
    (!persistWithoutConsumers &&
      (!message.terminal_consumer_ids?.length ||
        (!providedStore && (owner.connectionId === null || owner.canRotate))))
  ) {
    return { kind: "ephemeral" };
  }
  const store = providedStore ?? createTurnFinishedStore();
  return {
    kind: "durable",
    store,
    terminal: store.put(
      runtime.agentId,
      runtime.conversationId,
      message,
      owner,
      companion,
    ),
  };
}

function isEligibleOwner(
  runtime: ConversationRuntime,
  terminal: PersistedTurnFinished,
  connectionId: string,
): boolean {
  const connection = runtime.listener.connections.get(connectionId);
  if (!connection?.initialized) return false;
  const runtimeKey = getConversationRuntimeKey(
    runtime.agentId,
    runtime.conversationId,
  );
  if (!connection.subscriptions.has(runtimeKey)) return false;
  if (terminal.owner.connectionId === connectionId) return true;
  if (
    terminal.owner.lineageId &&
    connection.startupOwner.lineageId === terminal.owner.lineageId
  ) {
    return true;
  }
  if (!terminal.owner.canRotate) return false;
  if (runtime.activeConnectionId === connectionId) return true;
  if (runtime.activeConnectionId !== null) return false;
  runtime.activeConnectionId = connectionId;
  return true;
}

function enqueueTerminal(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  connectionId: string,
  terminal: PersistedTurnFinished,
  store: ReturnType<typeof createTurnFinishedStore>,
  interruptedStore?: TerminalAuthorityStore,
): void {
  const connection = runtime.listener.connections.get(connectionId);
  if (!connection) return;
  let pending = replayInFlight.get(connection);
  if (!pending) {
    pending = new Set();
    replayInFlight.set(connection, pending);
  }
  if (pending.has(terminal.id)) return;
  pending.add(terminal.id);
  let claimed = false;
  const state = runtime.listener.acceptedInputDispositionLedger?.journal?.store;
  const token = state ? randomUUID() : undefined;
  try {
    if (state) {
      claimed = !!store.claim(
        runtime.agentId,
        runtime.conversationId,
        terminal.id,
        connectionId,
        token,
      );
      if (!claimed) {
        pending.delete(terminal.id);
        return;
      }
    }
    const delivery = emitProtocolV2Message(
      socket,
      runtime,
      terminal.message,
      { agent_id: runtime.agentId, conversation_id: runtime.conversationId },
      toListenerConnection(connectionId),
      true,
      {
        idempotencyKey: terminal.id,
        ready: pendingTurnCommit(state, runtime),
        claim: () => {
          if (!isEligibleOwner(runtime, terminal, connectionId)) return false;
          if (
            terminal.owner.recoveryLineageId &&
            terminalAuthorityStatus(
              runtime,
              terminal,
              store.read(runtime.agentId, runtime.conversationId)?.terminals,
              interruptedStore,
            ) !== "current"
          )
            return false;
          if (state) {
            state.assertReadable();
            return (
              runtime.listener.connections.get(connectionId) === connection &&
              store
                .read(runtime.agentId, runtime.conversationId)
                ?.terminals.find((t) => t.id === terminal.id)?.claim?.token ===
                token
            );
          }
          claimed = !!store.claim(
            runtime.agentId,
            runtime.conversationId,
            terminal.id,
            connectionId,
          );
          return claimed;
        },
      },
    );
    void Promise.all(delivery.receipts.map((r) => r.settlement))
      .then((results) => {
        if (claimed && !results.includes("sent"))
          store.releaseClaim(
            runtime.agentId,
            runtime.conversationId,
            terminal.id,
            connectionId,
            token,
          );
      })
      .catch((error) =>
        debugWarn(
          "recovery",
          "Failed to reconcile terminal delivery claim",
          error,
        ),
      )
      .finally(() => pending.delete(terminal.id));
  } catch (error) {
    pending.delete(terminal.id);
    if (claimed)
      store.releaseClaim(
        runtime.agentId,
        runtime.conversationId,
        terminal.id,
        connectionId,
        token,
      );
    throw error;
  }
}

export function emitDurableTurnFinished(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  message: ReplayableTurnFinished,
  routing: Parameters<typeof emitProtocolV2Message>[4],
  providedStore?: ReturnType<typeof createTurnFinishedStore>,
  prepared = prepareTurnFinished(runtime, message, providedStore),
): void {
  if (prepared.kind === "ephemeral") {
    emitProtocolV2Message(
      socket,
      runtime,
      message,
      {
        agent_id: runtime.agentId,
        conversation_id: runtime.conversationId,
      },
      routing,
      true,
      {
        ready: pendingTurnCommit(
          runtime.listener.acceptedInputDispositionLedger?.journal?.store,
          runtime,
        ),
      },
    );
    return;
  }
  const authorityStatus = terminalAuthorityStatus(
    runtime,
    prepared.terminal,
    prepared.store.read(runtime.agentId, runtime.conversationId)?.terminals,
  );
  if (authorityStatus !== "current") {
    if (authorityStatus === "stale") {
      prepared.store.remove(
        runtime.agentId,
        runtime.conversationId,
        prepared.terminal.id,
      );
    }
    return;
  }
  const ownerId = prepared.terminal.owner.connectionId;
  if (!ownerId || !isEligibleOwner(runtime, prepared.terminal, ownerId)) return;
  enqueueTerminal(socket, runtime, ownerId, prepared.terminal, prepared.store);
}

export function replayPendingTurnFinishedToConnection(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  connectionId: string,
  providedStore?: ReturnType<typeof createTurnFinishedStore>,
  interruptedStore: TerminalAuthorityStore = createInterruptedTurnStore(),
): void {
  const connection = runtime.listener.connections.get(connectionId);
  const runtimeKey = getConversationRuntimeKey(
    runtime.agentId,
    runtime.conversationId,
  );
  if (!connection?.initialized || !connection.subscriptions.has(runtimeKey)) {
    return;
  }
  const store = providedStore ?? createTurnFinishedStore();
  const record = store.read(runtime.agentId, runtime.conversationId);
  if (!record) return;
  for (const terminal of record.terminals) {
    const authorityStatus = terminalAuthorityStatus(
      runtime,
      terminal,
      record.terminals,
      interruptedStore,
    );
    if (authorityStatus !== "current") {
      if (authorityStatus === "stale") {
        store.remove(runtime.agentId, runtime.conversationId, terminal.id);
      }
      continue;
    }
    if (!isEligibleOwner(runtime, terminal, connectionId)) continue;
    enqueueTerminal(
      socket,
      runtime,
      connectionId,
      terminal,
      store,
      interruptedStore,
    );
  }
}

export function acknowledgeTurnFinished(params: {
  runtime?: ConversationRuntime;
  agentId?: string | null;
  conversationId?: string;
  connectionId: string;
  idempotencyKey: string;
  consumerId: string;
  store?: ReturnType<typeof createTurnFinishedStore>;
}): boolean {
  const agentId = params.runtime?.agentId ?? params.agentId ?? null;
  const conversationId =
    params.runtime?.conversationId ?? params.conversationId;
  if (!conversationId) return false;
  try {
    return (params.store ?? createTurnFinishedStore()).acknowledge(
      agentId,
      conversationId,
      params.idempotencyKey,
      params.connectionId,
      params.consumerId,
    );
  } catch (error) {
    debugWarn("recovery", "Failed to retire acknowledged turn-finished", error);
    return false;
  }
}
