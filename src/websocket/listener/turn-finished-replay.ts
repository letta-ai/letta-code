import { randomUUID } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { getServerUrl } from "@/backend/api/server-url";
import { debugWarn } from "@/utils/debug";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { toListenerConnection } from "./connection";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import {
  emitProtocolV2Message,
  type OutboundMessageDelivery,
} from "./protocol-outbound";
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
    return snapshot.record.recoveryClaimCompletion?.state === "pending"
      ? "unknown"
      : "stale";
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

export function defaultTurnFinishedDirectory(): string {
  let serverUrl: string;
  try {
    serverUrl = getServerUrl();
  } catch {
    serverUrl = process.env.LETTA_BASE_URL ?? "uninitialized";
  }
  return join(
    resolveGlobalConfigDir(),
    "listener-terminal-state",
    Buffer.from(serverUrl).toString("base64url"),
  );
}

export function createTurnFinishedStore(
  directory = defaultTurnFinishedDirectory(),
  options: { lockAttempts?: number } = {},
) {
  const claimantToken = randomUUID();
  const files = createLegacyTerminalFiles(directory, options);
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
  const sweepExpiredRecords = (): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const scope = decodeTurnFinishedScope(entry.name.slice(0, -5));
      if (!scope) continue;
      try {
        files.transact(scope[0], scope[1], pruneExpiredTerminals);
      } catch (error) {
        debugWarn(
          "recovery",
          "Ignoring unreadable turn-finished record",
          error,
        );
      }
    }
  };

  sweepExpiredRecords();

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
    ): PersistedTurnFinished {
      return files.transact(agentId, conversationId, (rows) =>
        putTerminal(rows, agentId, conversationId, message, owner),
      );
    },
    claim(
      agentId: string | null,
      conversationId: string,
      id: string,
      connectionId: string,
    ): PersistedTurnFinished | null {
      return files.transact(agentId, conversationId, (rows) =>
        claimTerminal(rows, id, connectionId, claimantToken),
      );
    },
    releaseClaim(
      agentId: string | null,
      conversationId: string,
      id: string,
      connectionId: string,
    ): void {
      files.transact(agentId, conversationId, (rows) =>
        releaseTerminalClaim(rows, id, connectionId, claimantToken),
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

const replayInFlight = new Set<string>();

export type PreparedTurnFinished =
  | {
      kind: "durable";
      store: ReturnType<typeof createTurnFinishedStore>;
      terminal: PersistedTurnFinished;
    }
  | { kind: "ephemeral" };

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

function sendClaimedTerminal(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  connectionId: string,
  terminal: PersistedTurnFinished,
): OutboundMessageDelivery {
  return emitProtocolV2Message(
    socket,
    runtime,
    terminal.message,
    {
      agent_id: runtime.agentId,
      conversation_id: runtime.conversationId,
    },
    toListenerConnection(connectionId),
    true,
    { idempotencyKey: terminal.id },
  );
}

function observeDefiniteDrop(params: {
  delivery: OutboundMessageDelivery;
  store: ReturnType<typeof createTurnFinishedStore>;
  runtime: ConversationRuntime;
  terminal: PersistedTurnFinished;
  connectionId: string;
}): void {
  if (params.delivery.receipts.length === 0) {
    try {
      params.store.releaseClaim(
        params.runtime.agentId,
        params.runtime.conversationId,
        params.terminal.id,
        params.connectionId,
      );
    } catch (error) {
      debugWarn(
        "recovery",
        "Failed to release undelivered terminal claim",
        error,
      );
    }
    return;
  }
  void Promise.all(
    params.delivery.receipts.map((receipt) => receipt.settlement),
  )
    .then((settlements) => {
      if (settlements.every((settlement) => settlement === "dropped")) {
        params.store.releaseClaim(
          params.runtime.agentId,
          params.runtime.conversationId,
          params.terminal.id,
          params.connectionId,
        );
      }
    })
    .catch((error) => {
      debugWarn(
        "recovery",
        "Failed to reconcile terminal delivery claim",
        error,
      );
    });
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
  const claimed = prepared.store.claim(
    runtime.agentId,
    runtime.conversationId,
    prepared.terminal.id,
    ownerId,
  );
  if (claimed) {
    observeDefiniteDrop({
      delivery: sendClaimedTerminal(socket, runtime, ownerId, claimed),
      store: prepared.store,
      runtime,
      terminal: claimed,
      connectionId: ownerId,
    });
  }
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
    const inFlightKey = JSON.stringify([
      runtime.agentId,
      runtime.conversationId,
      terminal.id,
      connectionId,
    ]);
    if (replayInFlight.has(inFlightKey)) continue;
    const claimed = store.claim(
      runtime.agentId,
      runtime.conversationId,
      terminal.id,
      connectionId,
    );
    if (!claimed) continue;
    replayInFlight.add(inFlightKey);
    try {
      observeDefiniteDrop({
        delivery: sendClaimedTerminal(socket, runtime, connectionId, claimed),
        store,
        runtime,
        terminal: claimed,
        connectionId,
      });
    } finally {
      replayInFlight.delete(inFlightKey);
    }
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
