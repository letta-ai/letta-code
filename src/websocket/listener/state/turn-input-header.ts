import { randomUUID } from "node:crypto";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import type { RecoveryLineageSidecar } from "@/websocket/listener/recovery-lineage-sidecar";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import type { StateOp } from "@/websocket/listener/state/journal-values";
import { journalTurnScope } from "@/websocket/listener/state/turn-scope";
import {
  mainView,
  recoveryView,
  writeRecoveryLineageSnapshot,
  writeTurnRecord,
} from "@/websocket/listener/turn-record-rules";
import { inheritRecoveryCompletion } from "@/websocket/listener/turn-record-update";
import type {
  ConversationRuntime,
  IncomingMessage,
  InputIdentity,
} from "@/websocket/listener/types";

export type JournalCompanion = { ops: StateOp[]; installed?: () => void };
export function inputOtids(messages: IncomingMessage["messages"]): string[] {
  return messages.flatMap((message) =>
    typeof message.otid === "string" ? [message.otid] : [],
  );
}
function batchRecoveryOwner(inputs: readonly IncomingMessage[]) {
  let owner: IncomingMessage["recoveryOwner"];
  for (const input of inputs) {
    if (input.recoveryOwner === "sync") return "sync";
    owner ??= input.recoveryOwner;
  }
  return owner;
}

export function planTurnInput(
  runtime: ConversationRuntime,
  inputs: readonly IncomingMessage[],
  identities: readonly InputIdentity[],
  otids: string[],
  actor?: string | null,
  lineage?: string,
) {
  const state = runtime.listener.acceptedInputDispositionLedger?.journal?.store;
  const agentId = runtime.agentId;
  if (!state || !agentId) return;
  const journal = journalTurns(state);
  const scope = journalTurnScope(agentId, runtime.conversationId);
  let before: InterruptedTurnRecord | null;
  let previousSidecar: RecoveryLineageSidecar | null;
  const plan = journal.plan(scope, (rows) => {
    before = rows.main();
    const prior = before ? mainView(rows, before) : null;
    if (lineage && prior?.recoveryClaimCompletion?.lineageId !== lineage)
      throw new Error("Recovery lineage changed before input admission");
    const sidecar =
      !!lineage && prior?.recoveryClaimCompletion?.independentSuccessor;
    const continuing = runtime.turnLifecycle.currentLease !== null;
    const owner =
      continuing && prior
        ? sidecar
          ? recoveryView(rows, prior)
          : prior
        : null;
    const ids = new Map(
      [...(owner?.durableInputIdentities ?? []), ...identities].map((id) => [
        JSON.stringify([id.domain, id.id]),
        id,
      ]),
    );
    const mcpOriginatorIds = [
      ...new Set([
        ...(owner?.mcpOriginatorIds ?? []),
        ...inputs.flatMap((input) =>
          input.mcpOriginatorSuperRunId ? [input.mcpOriginatorSuperRunId] : [],
        ),
      ]),
    ];
    const update = {
      pendingSend: {
        phase: "prepared" as const,
        otid: otids[0] ?? randomUUID(),
        identities: [...identities],
        predecessor: owner
          ? {
              durableInputIdentities: owner.durableInputIdentities,
              terminalConsumerIds: owner.terminalConsumerIds,
              mcpOriginatorIds: owner.mcpOriginatorIds,
              actingUserId: owner.actingUserId,
            }
          : undefined,
      },
      mcpOriginatorIds: mcpOriginatorIds.length ? mcpOriginatorIds : undefined,
      durableInputIdentities: [...ids.values()],
      terminalConsumerIds: [
        ...new Set([
          ...(owner?.terminalConsumerIds ?? []),
          ...inputs.flatMap((input) => input.terminalConsumerIds ?? []),
        ]),
      ],
      actingUserId: actor === null ? undefined : (actor ?? owner?.actingUserId),
    };
    if (sidecar && lineage) {
      previousSidecar = rows.sidecar(agentId, runtime.conversationId, lineage);
      writeRecoveryLineageSnapshot(rows, {
        agentId,
        conversationId: runtime.conversationId,
        lineageId: lineage,
        update,
      });
      return;
    }
    const firstSendOtids = owner?.firstSendOtids ?? otids;
    writeTurnRecord(
      rows,
      {
        ...prior,
        recoveryOwner: owner ? owner.recoveryOwner : batchRecoveryOwner(inputs),
        agentId,
        conversationId: runtime.conversationId,
        runId: owner?.runId ?? null,
        results: owner?.results ?? [],
        toolCallIds: owner?.toolCallIds ?? [],
        unstartedToolCallIds: owner?.unstartedToolCallIds,
        workingDirectory:
          runtime.activeWorkingDirectory ??
          prior?.workingDirectory ??
          process.cwd(),
        firstSendOtids,
        requestOtid: owner?.requestOtid ?? update.pendingSend.otid,
        recoveryClaimCompletion: inheritRecoveryCompletion(
          prior,
          update,
          !!lineage,
        ),
        ...update,
      },
      prior?.revision ?? null,
    );
  });
  const change = plan.ops.find(
    (row) => row.table === "turns" || row.table === "lineages",
  );
  return {
    ...plan,
    undo(): JournalCompanion | undefined {
      if (
        !change ||
        state.read(change.table, change.key)?.value !== change.value
      )
        return;
      return journal.plan(scope, (rows) => {
        if (change.table === "turns") {
          if (before) rows.putMain(before);
          else rows.removeMain();
        } else if (previousSidecar) rows.putSidecar(previousSidecar);
        else if (lineage) {
          const current = rows.sidecar(
            agentId,
            runtime.conversationId,
            lineage,
          );
          if (current) rows.removeSidecar(current);
        }
      });
    },
  };
}
