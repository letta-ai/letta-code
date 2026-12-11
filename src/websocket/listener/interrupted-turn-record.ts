import { randomUUID } from "node:crypto";
import { reportListenerStateWriteFailure } from "@/telemetry/error-reporting";
import { debugWarn } from "@/utils/debug";
import {
  type JournalTurnStore,
  turnJournalAt,
} from "@/websocket/listener/state/journal-turn-store";
import { usesDurableTurns } from "@/websocket/listener/state/turn-directories";
import {
  journalTurnScope,
  turnCommitTicket,
} from "@/websocket/listener/state/turn-scope";
import { inheritRecoveryCompletion } from "@/websocket/listener/turn-record-update";
import { withInterruptedTurnDiskReserve } from "./interrupted-turn-disk-reserve";
import { collectInterruptedTurnInputOwnershipWithSidecars } from "./interrupted-turn-input-ownership";
import { defaultInterruptedTurnDirectory } from "./interrupted-turn-storage";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";
import type { RecoveryLineageSidecar } from "./recovery-lineage-sidecar";
import { createLegacyTurnFiles } from "./state/legacy-turn-files";
import {
  compactRetiredRecoverySidecar,
  mainView,
  markRecoveryClaimCompletionPending,
  mergeSettledRecoveryResult,
  type RecoveryAuthorityWrite,
  type RecoveryClaimCompletionPending,
  type RecoveryClaimCompletionRetirement,
  type RecoveryLineageSnapshotWrite,
  type RecoverySnapshot,
  readRecoverySnapshot,
  recoveryView,
  removeOrphanedSidecar,
  removeRetiredRecoverySidecar,
  removeTurnRecord,
  retiredRecoveryAuthority,
  retireRecoveryClaimCompletion,
  type SettledRecoveryResultMerge,
  withRecoveryAuthority,
  writeRecoveryLineageSnapshot,
  writeTurnRecord,
  writeWithRecoveryAuthority,
} from "./turn-record-rules";
import type { ConversationRuntime } from "./types";

export type { InterruptedTurnRecord } from "./interrupted-turn-types";
export {
  allRecordedResults,
  recordedToolResults,
} from "./recorded-tool-results";
export type ListenerStateWritePhase =
  | "run_observed"
  | "before_tool_execution"
  | "after_tool_execution";
type FileOptions = {
  fsyncDirectory?: (directory: string) => void;
  lockWaitMs?: number;
};
const journalRecords = new WeakMap<
  JournalTurnStore,
  ReturnType<typeof buildInterruptedTurnStore>
>();
export function createInterruptedTurnStore(
  directory = defaultInterruptedTurnDirectory(),
  dependencies: FileOptions = {},
) {
  const journal = turnJournalAt(directory);
  if (!journal) return buildInterruptedTurnStore(directory, dependencies);
  let store = journalRecords.get(journal);
  if (!store) {
    store = buildInterruptedTurnStore(directory, dependencies, journal);
    journalRecords.set(journal, store);
  }
  return store;
}
function buildInterruptedTurnStore(
  directory = defaultInterruptedTurnDirectory(),
  dependencies: FileOptions = {},
  journal?: JournalTurnStore,
) {
  const files =
    journal?.turns ?? createLegacyTurnFiles(directory, dependencies);
  const readMainView = (record: InterruptedTurnRecord) =>
    mainView(files.reader(record.agentId, record.conversationId), record);
  type TurnScope = Pick<InterruptedTurnRecord, "agentId" | "conversationId">;
  function list(): InterruptedTurnRecord[];
  function list(projection: "scopes"): TurnScope[];
  function list(projection?: "scopes"): TurnScope[] {
    if (projection === "scopes" && journal) return journal.scopes();
    try {
      const rawRecords = files.mains().records;
      const liveLineages = new Set(
        rawRecords.flatMap((record) => {
          const lineageId = record.recoveryClaimCompletion?.lineageId;
          return lineageId
            ? [`${record.agentId}\0${record.conversationId}\0${lineageId}`]
            : [];
        }),
      );
      for (const sidecar of journal ? [] : files.sidecars()) {
        if (sidecar.state === "retired") {
          continue;
        }
        const key = `${sidecar.agentId}\0${sidecar.conversationId}\0${sidecar.lineageId}`;
        if (liveLineages.has(key)) continue;
        files.transact(sidecar.agentId, sidecar.conversationId, (rows) =>
          removeOrphanedSidecar(rows, sidecar),
        );
      }
      return rawRecords.flatMap((record) => {
        try {
          return [readMainView(record)];
        } catch (error) {
          debugWarn(
            "recovery",
            "Ignoring interrupted-turn record with unreadable lineage sidecar",
            record.agentId,
            record.conversationId,
            error,
          );
          return [];
        }
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  const store = {
    journal,
    list,
    listDurableInputOwnership(scope?: {
      agentId: string | null;
      conversationId: string;
    }) {
      const key =
        scope && journalTurnScope(scope.agentId, scope.conversationId);
      const snapshot = key && journal ? journal.mains(key) : files.mains();
      return collectInterruptedTurnInputOwnershipWithSidecars(
        snapshot.records,
        readMainView,
        journal
          ? journal.sidecars(key, snapshot.unreadableScopes)
          : files.sidecars(),
        (agentId, conversationId) =>
          files.reader(agentId, conversationId).mainExists(),
        snapshot.unreadableScopes,
      );
    },
    read(
      agentId: string,
      conversationId: string,
    ): InterruptedTurnRecord | null {
      const rows = files.reader(agentId, conversationId);
      const current = rows.main();
      return current ? mainView(rows, current) : null;
    },
    readOrThrow(
      agentId: string,
      conversationId: string,
    ): InterruptedTurnRecord | null {
      const rows = files.reader(agentId, conversationId);
      const current = rows.mainOrThrow();
      return current ? mainView(rows, current) : null;
    },
    readRecoveryView(
      agentId: string,
      conversationId: string,
      lineageId: string,
    ): InterruptedTurnRecord | null {
      const rows = files.reader(agentId, conversationId);
      const current = rows.main();
      if (current?.recoveryClaimCompletion?.lineageId !== lineageId)
        return null;
      return recoveryView(rows, current);
    },
    readRecoverySnapshot(
      agentId: string,
      conversationId: string,
      lineageId: string,
    ): RecoverySnapshot | null {
      return files.transact(agentId, conversationId, (rows) =>
        readRecoverySnapshot(rows, lineageId),
      );
    },
    withRecoveryAuthority(params: {
      agentId: string;
      conversationId: string;
      lineageId: string;
      expectedRevision: string;
      action: () => boolean;
    }): boolean {
      if (journal) {
        const snapshot = store.readRecoverySnapshot(
          params.agentId,
          params.conversationId,
          params.lineageId,
        );
        return (
          snapshot?.revisionToken === params.expectedRevision && params.action()
        );
      }
      return files.transact(params.agentId, params.conversationId, (rows) =>
        withRecoveryAuthority(rows, params),
      );
    },
    readRetiredRecoveryAuthority(
      agentId: string,
      conversationId: string,
      lineageId: string,
    ) {
      return retiredRecoveryAuthority(
        files.reader(agentId, conversationId),
        agentId,
        conversationId,
        lineageId,
      );
    },
    listRecoverySidecars(scope?: string): RecoveryLineageSidecar[] {
      return journal ? journal.sidecars(scope) : files.sidecars();
    },
    compactRetiredRecoverySidecar(sidecar: RecoveryLineageSidecar) {
      return files.transact(sidecar.agentId, sidecar.conversationId, (rows) =>
        compactRetiredRecoverySidecar(rows, sidecar),
      );
    },
    removeRetiredRecoverySidecar(sidecar: RecoveryLineageSidecar) {
      return files.transact(sidecar.agentId, sidecar.conversationId, (rows) =>
        removeRetiredRecoverySidecar(rows, sidecar),
      );
    },
    write(
      record: InterruptedTurnRecord,
      expectedRevision?: string | null,
    ): InterruptedTurnRecord {
      files.prepare();
      return files.transact(record.agentId, record.conversationId, (rows) =>
        writeTurnRecord(rows, record, expectedRevision),
      );
    },
    writeWithRecoveryAuthority(
      params: RecoveryAuthorityWrite,
    ): InterruptedTurnRecord | null {
      return files.transact(
        params.record.agentId,
        params.record.conversationId,
        (rows) => writeWithRecoveryAuthority(rows, params),
      );
    },
    writeRecoveryLineageSnapshot(params: RecoveryLineageSnapshotWrite): {
      mainRevision: string;
      sidecarRevision: string;
    } {
      return files.transact(params.agentId, params.conversationId, (rows) =>
        writeRecoveryLineageSnapshot(rows, params),
      );
    },
    mergeSettledRecoveryResult(params: SettledRecoveryResultMerge): {
      revision: string;
      independentSuccessor: boolean;
    } {
      files.prepare();
      return files.transact(params.agentId, params.conversationId, (rows) =>
        mergeSettledRecoveryResult(rows, params),
      );
    },
    markRecoveryClaimCompletionPending(
      params: RecoveryClaimCompletionPending,
    ): InterruptedTurnRecord | null {
      return files.transact(params.agentId, params.conversationId, (rows) =>
        markRecoveryClaimCompletionPending(rows, params),
      );
    },
    retireRecoveryClaimCompletion(
      params: RecoveryClaimCompletionRetirement,
    ): "removed" | "preserved" | "stale" {
      return files.transact(params.agentId, params.conversationId, (rows) =>
        retireRecoveryClaimCompletion(rows, params),
      );
    },
    remove(
      agentId: string,
      conversationId: string,
      expectedRevision?: string | null,
    ): boolean {
      return files.transact(agentId, conversationId, (rows) =>
        removeTurnRecord(rows, expectedRevision),
      );
    },
  };
  return journal ? store : withInterruptedTurnDiskReserve(directory, store);
}
export function recordListenerWork(
  runtime: ConversationRuntime,
  update: Partial<
    Pick<
      InterruptedTurnRecord,
      | "runId"
      | "toolCallIds"
      | "unstartedToolCallIds"
      | "results"
      | "requestOtid"
      | "firstSendOtids"
      | "pendingSend"
      | "mcpOriginatorIds"
      | "actingUserId"
      | "recoveryClaimCompletion"
      | "durableInputIdentities"
      | "terminalConsumerIds"
      | "teleport"
    >
  >,
  phase: ListenerStateWritePhase,
  expectedRevision?: string | null,
  recoveryLineageId?: string,
  store = createInterruptedTurnStore(),
): string | undefined {
  if (!runtime.agentId || !usesDurableTurns(runtime.listener)) return undefined;
  const previous = store.read(runtime.agentId, runtime.conversationId);
  const sameRecoveryLineage =
    previous?.recoveryClaimCompletion !== undefined &&
    recoveryLineageId === previous.recoveryClaimCompletion.lineageId;
  const routingContexts = runtime.turnLifecycle.currentLease?.routingContexts;
  const turnUpdate = routingContexts ? { ...update, routingContexts } : update;
  const inheritedCompletion = inheritRecoveryCompletion(
    previous,
    turnUpdate,
    sameRecoveryLineage,
  );
  const consumesInheritedTeleport =
    previous?.teleport !== undefined &&
    update.durableInputIdentities?.some(
      (identity) =>
        identity.domain === "teleport" &&
        identity.id === previous.teleport?.teleportId,
    );
  const record: InterruptedTurnRecord = {
    revision: previous?.revision,
    agentId: runtime.agentId,
    conversationId: runtime.conversationId,
    runId: previous?.runId ?? null,
    toolCallIds: previous?.toolCallIds ?? [],
    unstartedToolCallIds: previous?.unstartedToolCallIds,
    results: previous?.results ?? [],
    settledRecoveryEffects: previous?.settledRecoveryEffects,
    pendingSend: previous?.pendingSend,
    mcpOriginatorIds: previous?.mcpOriginatorIds,
    firstSendOtids: previous?.firstSendOtids,
    requestOtid: previous?.requestOtid ?? randomUUID(),
    actingUserId: previous?.actingUserId,
    recoveryClaimCompletion: inheritedCompletion,
    durableInputIdentities: previous?.durableInputIdentities,
    routingContexts: previous?.routingContexts,
    terminalConsumerIds: previous?.terminalConsumerIds,
    teleport: consumesInheritedTeleport ? undefined : previous?.teleport,
    workingDirectory:
      runtime.activeWorkingDirectory ??
      previous?.workingDirectory ??
      process.cwd(),
    ...turnUpdate,
  };
  try {
    const independentRecoveryWrite =
      sameRecoveryLineage &&
      previous?.recoveryClaimCompletion?.independentSuccessor === true;
    const written = independentRecoveryWrite
      ? store.writeRecoveryLineageSnapshot({
          agentId: record.agentId,
          conversationId: record.conversationId,
          lineageId: recoveryLineageId as string,
          update: turnUpdate,
          expectedSidecarRevision: expectedRevision ?? undefined,
        })
      : store.write(
          record,
          expectedRevision === undefined
            ? (previous?.revision ?? null)
            : expectedRevision,
        );
    const durableInputIdentities = independentRecoveryWrite
      ? (update.durableInputIdentities ??
        previous?.recoveryClaimCompletion?.effectInputIdentities ??
        [])
      : ((written as InterruptedTurnRecord).durableInputIdentities ?? []);
    const durableIdentityKeys = new Set(
      durableInputIdentities.map(
        (identity) => `${identity.domain}:${identity.id}`,
      ),
    );
    for (const [
      batchId,
      identities,
    ] of runtime.dequeuedInputIdentitiesByBatchId) {
      if (
        identities.length > 0 &&
        identities.every((identity) =>
          durableIdentityKeys.has(`${identity.domain}:${identity.id}`),
        )
      ) {
        runtime.dequeuedInputIdentitiesByBatchId.delete(batchId);
      }
    }
    return independentRecoveryWrite
      ? (written as { sidecarRevision: string }).sidecarRevision
      : (written as InterruptedTurnRecord).revision;
  } catch (error) {
    reportListenerStateWriteFailure({
      phase,
      error,
      agentId: record.agentId,
      conversationId: record.conversationId,
      runId: record.runId ?? runtime.activeRunId ?? undefined,
      toolCallId: record.toolCallIds[0],
    });
    throw error;
  }
}
export async function recordListenerWorkRetriably(
  runtime: ConversationRuntime,
  update: Parameters<typeof recordListenerWork>[1],
  phase: ListenerStateWritePhase,
  expectedRevision?: string | null,
  recoveryLineageId?: string,
  options: {
    shouldContinue?: () => boolean;
    retryDelayMs?: number;
    lockWaitMs?: number;
    store?: ReturnType<typeof createInterruptedTurnStore>;
  } = {},
): Promise<string | undefined> {
  const store =
    options.store ??
    createInterruptedTurnStore(defaultInterruptedTurnDirectory(), {
      lockWaitMs: options.lockWaitMs ?? 25,
    });
  using _stage =
    store.journal && update.results
      ? await store.journal.values.stage(update.results)
      : undefined;
  let retryExpectedRevision = expectedRevision;
  while (options.shouldContinue?.() !== false) {
    try {
      const revision = recordListenerWork(
        runtime,
        update,
        phase,
        retryExpectedRevision,
        recoveryLineageId,
        store,
      );
      if (store.journal)
        await store.journal.state.durable(
          turnCommitTicket(store.journal.state, runtime),
        );
      return revision;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (store.journal && phase === "after_tool_execution")
      )
        throw error;
      if (
        error.message === "Interrupted-turn revision changed" ||
        error.message === "Recovery lineage revision changed" ||
        (phase === "run_observed" &&
          error.message ===
            "Interrupted-turn revision cannot recreate a record")
      ) {
        if (!runtime.agentId) throw error;
        const current = store.read(runtime.agentId, runtime.conversationId);
        if (recoveryLineageId) {
          if (
            current?.recoveryClaimCompletion?.lineageId !== recoveryLineageId
          ) {
            throw error;
          }
          retryExpectedRevision =
            store.readRecoverySnapshot(
              runtime.agentId,
              runtime.conversationId,
              recoveryLineageId,
            )?.revisionToken ?? null;
        } else if (phase !== "run_observed") {
          throw error;
        } else {
          retryExpectedRevision = current?.revision ?? null;
        }
      } else if (
        error.message !== "Timed out acquiring durable filesystem lock"
      ) {
        throw error;
      }
      await new Promise<void>((resolve) =>
        setTimeout(resolve, options.retryDelayMs ?? 10),
      );
    }
  }
  throw new Error("Interrupted durable write lost authority before commit");
}
export function forgetListenerWork(
  runtime: ConversationRuntime,
  expectedRevision?: string | null,
): void {
  if (runtime.agentId && usesDurableTurns(runtime.listener)) {
    const store = createInterruptedTurnStore();
    if (expectedRevision !== undefined) {
      const current = store.read(runtime.agentId, runtime.conversationId);
      if (
        current &&
        (current?.revision ?? null) === expectedRevision &&
        (current.teleport || current.teleportId)
      ) {
        return;
      }
      store.remove(runtime.agentId, runtime.conversationId, expectedRevision);
    }
  }
}
