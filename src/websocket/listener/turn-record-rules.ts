import { randomUUID } from "node:crypto";
import type { ApprovalResult } from "@/agent/approval-execution";
import { stampInterruptedTurnRevision } from "./interrupted-turn-revision";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";
import type { RecoveryLineageSidecar } from "./recovery-lineage-sidecar";
import type { TurnRowReader, TurnRows } from "./state/turn-rows";

export type RecoverySnapshot = {
  record: InterruptedTurnRecord;
  revisionToken: string;
};

export type RecoveryAuthorityWrite = {
  record: InterruptedTurnRecord;
  expectedRevision: string;
  lineageId: string;
  expectedAuthorityRevision: string;
};

export type RecoveryLineageSnapshotWrite = {
  agentId: string;
  conversationId: string;
  lineageId: string;
  update: Partial<
    Pick<
      InterruptedTurnRecord,
      | "runId"
      | "toolCallIds"
      | "unstartedToolCallIds"
      | "results"
      | "pendingSend"
      | "mcpOriginatorIds"
      | "requestOtid"
      | "actingUserId"
      | "durableInputIdentities"
      | "terminalConsumerIds"
      | "routingContexts"
      | "teleport"
    >
  >;
  expectedSidecarRevision?: string;
};

export type SettledRecoveryResultMerge = {
  agentId: string;
  conversationId: string;
  lineageId: string;
  result: ApprovalResult;
};

export type RecoveryClaimCompletionPending = {
  agentId: string;
  conversationId: string;
  lineageId: string;
  expectedRevision: string;
};

export type RecoveryClaimCompletionRetirement = {
  agentId: string;
  conversationId: string;
  lineageId: string;
  pendingRevision: string;
};

function initialSidecar(
  current: InterruptedTurnRecord,
): RecoveryLineageSidecar {
  const marker = current.recoveryClaimCompletion;
  if (
    !marker?.independentSuccessor ||
    !current.revision ||
    !marker.effectRevision
  ) {
    throw new Error("Independent recovery lineage is not durable");
  }
  const exactResults: ApprovalResult[] = [];
  for (const effect of current.settledRecoveryEffects ?? []) {
    if (effect.lineageId !== marker.lineageId) continue;
    const index = exactResults.findIndex(
      (result) => result.tool_call_id === effect.result.tool_call_id,
    );
    if (index >= 0) exactResults[index] = effect.result;
    else exactResults.push(effect.result);
  }
  return {
    revision: randomUUID(),
    agentId: current.agentId,
    conversationId: current.conversationId,
    lineageId: marker.lineageId,
    sourceMainRevision: marker.effectRevision,
    state: marker.state,
    runId: marker.effectRunId ?? null,
    toolCallIds: [...(marker.effectToolCallIds ?? [])],
    unstartedToolCallIds: marker.effectUnstartedToolCallIds
      ? [...marker.effectUnstartedToolCallIds]
      : undefined,
    results: [...(marker.effectResults ?? [])],
    exactResults,
    pendingSend: marker.effectPendingSend,
    mcpOriginatorIds: marker.effectMcpOriginatorIds,
    requestOtid: marker.effectRequestOtid ?? current.requestOtid,
    workingDirectory: marker.effectWorkingDirectory ?? current.workingDirectory,
    actingUserId: marker.effectActingUserId ?? undefined,
    durableInputIdentities: [...(marker.effectInputIdentities ?? [])],
    terminalConsumerIds: [...(marker.effectTerminalConsumerIds ?? [])],
    routingContexts: marker.effectRoutingContexts,
    teleport: marker.effectTeleport,
  };
}

function retireSidecar(
  rows: TurnRows,
  current: InterruptedTurnRecord,
  existing?: RecoveryLineageSidecar | null,
): RecoveryLineageSidecar {
  const marker = current.recoveryClaimCompletion;
  if (!marker || !current.revision)
    throw new Error("Recovery lineage authority is not durable");
  const previous =
    existing ??
    (marker.independentSuccessor
      ? initialSidecar(current)
      : {
          revision: current.revision,
          agentId: current.agentId,
          conversationId: current.conversationId,
          lineageId: marker.lineageId,
          sourceMainRevision: current.revision,
          state: marker.state,
          runId: current.runId,
          toolCallIds: [...current.toolCallIds],
          unstartedToolCallIds: current.unstartedToolCallIds,
          results: [...current.results],
          pendingSend: current.pendingSend,
          mcpOriginatorIds: current.mcpOriginatorIds,
          requestOtid: current.requestOtid,
          workingDirectory: current.workingDirectory,
          actingUserId: current.actingUserId,
          durableInputIdentities: current.durableInputIdentities,
          terminalConsumerIds: current.terminalConsumerIds,
          routingContexts: current.routingContexts,
          teleport: current.teleport,
        });
  const retired: RecoveryLineageSidecar = {
    ...previous,
    revision: randomUUID(),
    state: "retired",
    retiredInterruptedRevision: previous.sourceMainRevision,
    retiredAuthorityRevision:
      previous.pendingAuthorityRevision ?? previous.revision,
    retiredAt: Date.now(),
  };
  rows.putSidecar(retired);
  return retired;
}

function compactRetiredSidecar(
  rows: TurnRows,
  retired: RecoveryLineageSidecar,
): RecoveryLineageSidecar {
  const current = rows.sidecar(
    retired.agentId,
    retired.conversationId,
    retired.lineageId,
  );
  if (current?.state !== "retired" || current.revision !== retired.revision)
    return current ?? retired;
  const compact: RecoveryLineageSidecar = {
    revision: randomUUID(),
    agentId: current.agentId,
    conversationId: current.conversationId,
    lineageId: current.lineageId,
    sourceMainRevision: current.sourceMainRevision,
    state: "retired",
    runId: null,
    toolCallIds: [],
    results: [],
    requestOtid: "",
    workingDirectory: "",
    retiredInterruptedRevision: current.retiredInterruptedRevision,
    retiredAuthorityRevision: current.retiredAuthorityRevision,
    retiredAt: current.retiredAt,
  };
  rows.putSidecar(compact);
  return compact;
}

function compactRetiredSidecarReference(
  rows: TurnRows,
  retired: RecoveryLineageSidecar,
): RecoveryLineageSidecar {
  const current = rows.sidecar(
    retired.agentId,
    retired.conversationId,
    retired.lineageId,
  );
  if (current?.state !== "retired" || current.revision !== retired.revision)
    return current ?? retired;
  if (
    current.runId === null &&
    current.unstartedToolCallIds === undefined &&
    current.results.length === 0 &&
    current.requestOtid === "" &&
    current.workingDirectory === "" &&
    current.actingUserId === undefined &&
    current.durableInputIdentities === undefined &&
    current.terminalConsumerIds === undefined &&
    current.pendingAuthorityRevision === undefined
  ) {
    return current;
  }
  const compact: RecoveryLineageSidecar = {
    revision: randomUUID(),
    agentId: current.agentId,
    conversationId: current.conversationId,
    lineageId: current.lineageId,
    sourceMainRevision: current.sourceMainRevision,
    state: "retired",
    runId: null,
    toolCallIds: [...current.toolCallIds],
    results: [],
    exactResults: current.exactResults,
    requestOtid: "",
    workingDirectory: "",
    teleport: current.teleport,
    retiredInterruptedRevision: current.retiredInterruptedRevision,
    retiredAuthorityRevision: current.retiredAuthorityRevision,
    retiredAt: current.retiredAt,
  };
  rows.putSidecar(compact);
  return compact;
}

export function retiredRecoveryAuthority(
  rows: TurnRowReader,
  agentId: string,
  conversationId: string,
  lineageId: string,
): {
  interruptedRevision: string;
  authorityRevision?: string;
} | null {
  const sidecar = rows.sidecar(agentId, conversationId, lineageId);
  if (sidecar?.state !== "retired") return null;
  if (sidecar.retiredInterruptedRevision && sidecar.retiredAuthorityRevision) {
    return {
      interruptedRevision: sidecar.retiredInterruptedRevision,
      authorityRevision: sidecar.retiredAuthorityRevision,
    };
  }
  return { interruptedRevision: sidecar.sourceMainRevision };
}

export function recoveryView(
  rows: TurnRowReader,
  current: InterruptedTurnRecord,
): InterruptedTurnRecord | null {
  const marker = current.recoveryClaimCompletion;
  if (!marker) return current;
  if (!marker.independentSuccessor) return current;
  const sidecar = rows.sidecar(
    current.agentId,
    current.conversationId,
    marker.lineageId,
  );
  if (sidecar?.state === "retired") return null;
  const effect = sidecar ?? initialSidecar(current);
  const results = new Map(
    effect.results.map((result) => [result.tool_call_id, result]),
  );
  for (const result of effect.exactResults ?? []) {
    results.set(result.tool_call_id, result);
  }
  return {
    ...current,
    revision: effect.sourceMainRevision,
    runId: effect.runId,
    toolCallIds: [...effect.toolCallIds],
    unstartedToolCallIds: effect.unstartedToolCallIds
      ? [...effect.unstartedToolCallIds]
      : undefined,
    results: [...results.values()],
    settledRecoveryEffects: undefined,
    pendingSend: effect.pendingSend,
    mcpOriginatorIds: effect.mcpOriginatorIds,
    requestOtid: effect.requestOtid,
    workingDirectory: effect.workingDirectory,
    actingUserId: effect.actingUserId,
    durableInputIdentities: effect.durableInputIdentities
      ? [...effect.durableInputIdentities]
      : undefined,
    terminalConsumerIds: effect.terminalConsumerIds
      ? [...effect.terminalConsumerIds]
      : undefined,
    teleport: effect.teleport,
    routingContexts: effect.routingContexts,
    recoveryClaimCompletion: {
      ...marker,
      state: effect.state === "pending" ? "pending" : "running",
    },
  };
}

export function mainView(
  rows: TurnRowReader,
  current: InterruptedTurnRecord,
): InterruptedTurnRecord {
  const marker = current.recoveryClaimCompletion;
  if (!marker?.independentSuccessor) return current;
  const sidecar = rows.sidecar(
    current.agentId,
    current.conversationId,
    marker.lineageId,
  );
  if (!sidecar) return current;
  if (sidecar.state === "pending") {
    return {
      ...current,
      recoveryClaimCompletion: { ...marker, state: "pending" },
    };
  }
  if (sidecar.state !== "retired") return current;
  const retiredToolCallIds = new Set(sidecar.toolCallIds);
  const retainedResults = new Map(
    current.results
      .filter((result) => !retiredToolCallIds.has(result.tool_call_id))
      .map((result) => [result.tool_call_id, result]),
  );
  for (const result of sidecar.exactResults ?? []) {
    retainedResults.set(result.tool_call_id, result);
  }
  const retainedToolCallIds = new Set(retainedResults.keys());
  return {
    ...current,
    recoveryClaimCompletion: undefined,
    toolCallIds: [
      ...new Set([
        ...current.toolCallIds.filter(
          (toolCallId) => !retiredToolCallIds.has(toolCallId),
        ),
        ...retainedToolCallIds,
      ]),
    ],
    results: [...retainedResults.values()],
    unstartedToolCallIds: current.unstartedToolCallIds?.filter(
      (toolCallId) =>
        !retiredToolCallIds.has(toolCallId) &&
        !retainedToolCallIds.has(toolCallId),
    ),
    teleport:
      sidecar.teleport &&
      current.teleport?.teleportId === sidecar.teleport.teleportId
        ? undefined
        : current.teleport,
    settledRecoveryEffects: current.settledRecoveryEffects?.filter(
      (effect) => effect.lineageId !== marker.lineageId,
    ),
  };
}

function snapshotSidecar(
  rows: TurnRowReader,
  current: InterruptedTurnRecord,
): RecoverySnapshot | null {
  const marker = current.recoveryClaimCompletion;
  if (!marker?.independentSuccessor) return null;
  const record = recoveryView(rows, current);
  if (!record) return null;
  const sidecar = rows.sidecar(
    current.agentId,
    current.conversationId,
    marker.lineageId,
  );
  return {
    record,
    revisionToken: sidecar?.revision ?? `main:${current.revision ?? "none"}`,
  };
}

export function readRecoverySnapshot(
  rows: TurnRows,
  lineageId: string,
): RecoverySnapshot | null {
  const current = rows.main();
  if (!current && rows.mainExists()) {
    throw new Error("Interrupted-turn authority is unreadable");
  }
  if (current?.recoveryClaimCompletion?.lineageId !== lineageId) return null;
  if (current.recoveryClaimCompletion.independentSuccessor !== true) {
    return current.revision
      ? { record: current, revisionToken: current.revision }
      : null;
  }
  const marker = current.recoveryClaimCompletion;
  if (
    marker?.lineageId &&
    !rows.sidecar(current.agentId, current.conversationId, marker.lineageId)
  ) {
    rows.putSidecar(initialSidecar(current));
  }
  return snapshotSidecar(rows, current);
}

export function withRecoveryAuthority(
  rows: TurnRows,
  params: {
    lineageId: string;
    expectedRevision: string;
    action: () => boolean;
  },
): boolean {
  const snapshot = readRecoverySnapshot(rows, params.lineageId);
  return snapshot?.revisionToken === params.expectedRevision && params.action();
}

export function removeOrphanedSidecar(
  rows: TurnRows,
  sidecar: RecoveryLineageSidecar,
): void {
  const current = rows.main();
  if (!rows.mainExists()) {
    rows.removeSidecar(sidecar);
  } else if (
    current &&
    current.recoveryClaimCompletion?.lineageId !== sidecar.lineageId
  ) {
    rows.removeSidecar(sidecar);
  }
}

function isCurrentRetiredSidecar(
  rows: TurnRows,
  sidecar: RecoveryLineageSidecar,
): RecoveryLineageSidecar | null {
  const current = rows.sidecar(
    sidecar.agentId,
    sidecar.conversationId,
    sidecar.lineageId,
  );
  if (current?.state !== "retired" || current.revision !== sidecar.revision)
    return null;
  return current;
}

export function compactRetiredRecoverySidecar(
  rows: TurnRows,
  sidecar: RecoveryLineageSidecar,
): boolean {
  if (!isCurrentRetiredSidecar(rows, sidecar)) return false;
  const current = rows.main();
  if (current?.recoveryClaimCompletion?.lineageId === sidecar.lineageId) {
    compactRetiredSidecarReference(rows, sidecar);
  } else {
    compactRetiredSidecar(rows, sidecar);
  }
  return true;
}

export function removeRetiredRecoverySidecar(
  rows: TurnRows,
  sidecar: RecoveryLineageSidecar,
): boolean {
  const retired = isCurrentRetiredSidecar(rows, sidecar);
  if (!retired) return false;
  const current = rows.main();
  if (current?.recoveryClaimCompletion?.lineageId === sidecar.lineageId) {
    return false;
  }
  compactRetiredSidecar(rows, sidecar);
  rows.removeSidecar(retired);
  return true;
}

export function writeTurnRecord(
  rows: TurnRows,
  record: InterruptedTurnRecord,
  expectedRevision?: string | null,
): InterruptedTurnRecord {
  const current = rows.main();
  const retiredSidecar =
    current?.recoveryClaimCompletion?.independentSuccessor === true
      ? rows.sidecar(
          current.agentId,
          current.conversationId,
          current.recoveryClaimCompletion.lineageId,
        )
      : null;
  if (
    retiredSidecar?.state === "retired" &&
    record.recoveryClaimCompletion?.lineageId === retiredSidecar.lineageId
  ) {
    throw new Error("Recovery lineage retired");
  }
  if (!current && record.revision) {
    throw new Error("Interrupted-turn revision cannot recreate a record");
  }
  if (
    expectedRevision !== undefined &&
    (current?.revision ?? null) !== expectedRevision
  ) {
    throw new Error("Interrupted-turn revision changed");
  }
  const written = stampInterruptedTurnRevision(record);
  rows.putMain(written);
  return written;
}

export function writeWithRecoveryAuthority(
  rows: TurnRows,
  params: RecoveryAuthorityWrite,
): InterruptedTurnRecord | null {
  let written: InterruptedTurnRecord | null = null;
  const guarded = withRecoveryAuthority(rows, {
    lineageId: params.lineageId,
    expectedRevision: params.expectedAuthorityRevision,
    action: () => {
      const current = rows.main();
      if (current?.revision !== params.expectedRevision) return false;
      written = stampInterruptedTurnRevision(params.record);
      rows.putMain(written);
      return true;
    },
  });
  return guarded ? written : null;
}

export function writeRecoveryLineageSnapshot(
  rows: TurnRows,
  params: RecoveryLineageSnapshotWrite,
): { mainRevision: string; sidecarRevision: string } {
  const current = rows.main();
  const marker = current?.recoveryClaimCompletion;
  if (
    !current?.revision ||
    marker?.lineageId !== params.lineageId ||
    !marker.independentSuccessor
  ) {
    throw new Error("Independent recovery lineage changed");
  }
  const previous =
    rows.sidecar(params.agentId, params.conversationId, params.lineageId) ??
    initialSidecar(current);
  if (previous.state !== "running") {
    throw new Error("Recovery lineage is not running");
  }
  if (
    params.expectedSidecarRevision !== undefined &&
    previous.revision !== params.expectedSidecarRevision
  ) {
    throw new Error("Recovery lineage revision changed");
  }
  const toolCallIds = params.update.toolCallIds
    ? [...new Set([...previous.toolCallIds, ...params.update.toolCallIds])]
    : previous.toolCallIds;
  const results = params.update.results
    ? [...params.update.results]
    : previous.results;
  const exactResultIds = new Set(
    (previous.exactResults ?? []).map((result) => result.tool_call_id),
  );
  const written: RecoveryLineageSidecar = {
    ...previous,
    revision: randomUUID(),
    toolCallIds,
    results,
    ...(params.update.runId !== undefined
      ? { runId: params.update.runId }
      : {}),
    ...(Object.hasOwn(params.update, "unstartedToolCallIds")
      ? {
          unstartedToolCallIds:
            params.update.unstartedToolCallIds === undefined
              ? undefined
              : params.update.unstartedToolCallIds.filter(
                  (toolCallId) => !exactResultIds.has(toolCallId),
                ),
        }
      : {}),
    ...(Object.hasOwn(params.update, "pendingSend")
      ? { pendingSend: params.update.pendingSend }
      : {}),
    ...(Object.hasOwn(params.update, "mcpOriginatorIds")
      ? { mcpOriginatorIds: params.update.mcpOriginatorIds }
      : {}),
    ...(params.update.requestOtid
      ? { requestOtid: params.update.requestOtid }
      : {}),
    ...(Object.hasOwn(params.update, "actingUserId")
      ? { actingUserId: params.update.actingUserId }
      : {}),
    ...(params.update.durableInputIdentities
      ? {
          durableInputIdentities: [...params.update.durableInputIdentities],
        }
      : {}),
    ...(params.update.terminalConsumerIds
      ? {
          terminalConsumerIds: [...params.update.terminalConsumerIds],
        }
      : {}),
    ...(Object.hasOwn(params.update, "routingContexts")
      ? { routingContexts: params.update.routingContexts }
      : {}),
    ...(Object.hasOwn(params.update, "teleport")
      ? { teleport: params.update.teleport }
      : {}),
  };
  rows.putSidecar(written);
  return {
    mainRevision: current.revision,
    sidecarRevision: written.revision,
  };
}

export function mergeSettledRecoveryResult(
  rows: TurnRows,
  params: SettledRecoveryResultMerge,
): { revision: string; independentSuccessor: boolean } {
  const current = rows.main();
  const marker = current?.recoveryClaimCompletion;
  if (!current || marker?.lineageId !== params.lineageId) {
    throw new Error("Recovery lineage changed before exact result commit");
  }
  if (marker.independentSuccessor) {
    if (!current.revision) {
      throw new Error("Independent successor has no durable revision");
    }
    const previous =
      rows.sidecar(params.agentId, params.conversationId, params.lineageId) ??
      initialSidecar(current);
    if (previous.state !== "running") {
      throw new Error("Recovery lineage is not running");
    }
    const exactResults = [...(previous.exactResults ?? [])];
    const resultIndex = exactResults.findIndex(
      (result) => result.tool_call_id === params.result.tool_call_id,
    );
    if (resultIndex >= 0) exactResults[resultIndex] = params.result;
    else exactResults.push(params.result);
    rows.putSidecar({
      ...previous,
      revision: randomUUID(),
      exactResults,
      unstartedToolCallIds: previous.unstartedToolCallIds?.filter(
        (toolCallId) => toolCallId !== params.result.tool_call_id,
      ),
    });
    return { revision: current.revision, independentSuccessor: true };
  }
  const revision = randomUUID();
  const written: InterruptedTurnRecord = {
    ...current,
    revision,
    results: marker.independentSuccessor
      ? current.results
      : [
          ...current.results.filter(
            (result) => result.tool_call_id !== params.result.tool_call_id,
          ),
          params.result,
        ],
    settledRecoveryEffects: [
      ...(current.settledRecoveryEffects ?? []).filter(
        (effect) =>
          effect.lineageId !== params.lineageId ||
          effect.result.tool_call_id !== params.result.tool_call_id,
      ),
      { lineageId: params.lineageId, result: params.result },
    ],
    unstartedToolCallIds: marker.independentSuccessor
      ? current.unstartedToolCallIds
      : current.unstartedToolCallIds?.filter(
          (toolCallId) => toolCallId !== params.result.tool_call_id,
        ),
  };
  rows.putMain(written);
  return {
    revision,
    independentSuccessor: false,
  };
}

export function markRecoveryClaimCompletionPending(
  rows: TurnRows,
  params: RecoveryClaimCompletionPending,
): InterruptedTurnRecord | null {
  const current = rows.main();
  const marker = current?.recoveryClaimCompletion;
  if (!current?.revision || !marker || marker.lineageId !== params.lineageId) {
    return null;
  }
  if (marker.independentSuccessor) {
    const previous =
      rows.sidecar(params.agentId, params.conversationId, params.lineageId) ??
      initialSidecar(current);
    if (
      previous.state === "retired" ||
      previous.revision !== params.expectedRevision
    )
      return null;
    const pending =
      previous.state === "pending"
        ? previous
        : {
            ...previous,
            pendingAuthorityRevision: previous.revision,
            revision: randomUUID(),
            state: "pending" as const,
          };
    if (pending !== previous) rows.putSidecar(pending);
    const view = recoveryView(rows, current);
    return view ? { ...view, revision: pending.revision } : null;
  }
  if (current.revision !== params.expectedRevision) return null;
  if (marker.state === "pending") return current;
  const written: InterruptedTurnRecord = {
    ...current,
    revision: randomUUID(),
    recoveryClaimCompletion: {
      ...marker,
      state: "pending",
      effectRevision: current.revision,
    },
  };
  rows.putMain(written);
  return written;
}

export function retireRecoveryClaimCompletion(
  rows: TurnRows,
  params: RecoveryClaimCompletionRetirement,
): "removed" | "preserved" | "stale" {
  const current = rows.main();
  const marker = current?.recoveryClaimCompletion;
  if (!current || !marker || marker.lineageId !== params.lineageId) {
    return "stale";
  }
  if (marker.independentSuccessor) {
    const existing = rows.sidecar(
      params.agentId,
      params.conversationId,
      params.lineageId,
    );
    const previous = existing ?? initialSidecar(current);
    if (
      previous.state !== "pending" ||
      (existing !== null &&
        previous.revision !== params.pendingRevision &&
        current.revision !== params.pendingRevision)
    ) {
      if (previous.state === "retired") return "stale";
      throw new Error("Recovery lineage pending revision changed");
    }
    retireSidecar(rows, current, previous);
    return "preserved";
  }
  if (
    current.revision === params.pendingRevision &&
    !marker.independentSuccessor
  ) {
    retireSidecar(rows, current);
    rows.removeMain();
    return "removed";
  }
  if (!current.revision || !marker.independentSuccessor) return "stale";
  const retiredEffects = (current.settledRecoveryEffects ?? []).filter(
    (effect) => effect.lineageId === params.lineageId,
  );
  const retiredToolCallIds = new Set([
    ...(marker.effectToolCallIds ?? []),
    ...retiredEffects.map((effect) => effect.result.tool_call_id),
  ]);
  const preserved: InterruptedTurnRecord = {
    ...current,
    revision: randomUUID(),
    recoveryClaimCompletion: undefined,
    toolCallIds: current.toolCallIds.filter(
      (toolCallId) => !retiredToolCallIds.has(toolCallId),
    ),
    results: current.results.filter(
      (result) => !retiredToolCallIds.has(result.tool_call_id),
    ),
    unstartedToolCallIds: current.unstartedToolCallIds?.filter(
      (toolCallId) => !retiredToolCallIds.has(toolCallId),
    ),
    settledRecoveryEffects: current.settledRecoveryEffects?.filter(
      (effect) => effect.lineageId !== params.lineageId,
    ),
  };
  rows.putMain(preserved);
  return "preserved";
}

export function removeTurnRecord(
  rows: TurnRows,
  expectedRevision?: string | null,
): boolean {
  const current = rows.main();
  if (!current) return expectedRevision === undefined;
  if (
    expectedRevision !== undefined &&
    (current.revision ?? null) !== expectedRevision
  ) {
    return false;
  }
  rows.removeMain({ tolerateMissing: true });
  return true;
}
