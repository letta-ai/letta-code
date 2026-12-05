import type { InputTeleportContinuePayload } from "@/types/teleport-protocol";
import {
  afterInputCommit,
  waitForOutput,
} from "@/websocket/listener/state/input-output";
import { getOrCreateProcessTransport } from "./connection";
import { getConversationWorkingDirectory } from "./cwd";
import {
  commitAdmittedInput,
  type commitInputDisposition,
  forgetQueuedInputDisposition,
  reserveAdmittedInput,
  teleportInputIdentity,
} from "./input-disposition";
import { hasLiveAcceptedInputOwnerWithOriginatorRetirement } from "./input-disposition-ownership";
import { rollbackInputDisposition } from "./input-disposition-rollback";
import { restoreInputRuntimeState } from "./input-runtime-state";
import { withDirectInputHandoff } from "./queued-input-handoff";
import {
  buildTeleportContinuationMessages,
  clearExpectedInboundTeleport,
  clearPriorReadyTeleports,
  isInboundTeleportExpected,
} from "./teleport";
import type { ListenerTransport } from "./transport";
import type { handleIncomingMessage } from "./turn";
import { finishListenerTurn } from "./turn-terminal";
import type {
  ConversationRuntime,
  ListenerConnectionId,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

const HANDOFF_MISMATCH =
  "Teleport continuation does not match the expected handoff";

export type AcknowledgeInput = (
  accepted: boolean,
  error?: string,
  disposition?: "started" | "queued",
  deliveryHandling?: "create" | "refresh",
  mayRecreateOwner?: () => boolean,
) => unknown;

export async function admitTeleportContinueInput(params: {
  listener: ListenerRuntime;
  scopedRuntime: ConversationRuntime;
  connectionId: ListenerConnectionId;
  agentId: string;
  conversationId: string;
  payload: InputTeleportContinuePayload;
  originatorSuperRunId?: string;
  onStatusChange: StartListenerOptions["onStatusChange"];
  acknowledgeInput: AcknowledgeInput;
  runDetachedListenerTask: (
    commandName: string,
    task: () => Promise<void>,
  ) => void;
  processIncomingMessage: typeof handleIncomingMessage;
  socket?: ListenerTransport;
  subscribeToScope?: () => void;
  connectionIsCurrent?: () => boolean;
  commitDisposition?: typeof commitInputDisposition;
}): Promise<void> {
  const {
    listener,
    scopedRuntime,
    connectionId,
    agentId,
    conversationId,
    payload,
    acknowledgeInput,
  } = params;
  const connection = listener.connections.get(connectionId);
  const expectedId = scopedRuntime.expectedTeleportId;
  const busyOnArrival = scopedRuntime.turnLifecycle.kind !== "idle";
  const connectionIsCurrent = () =>
    (params.connectionIsCurrent?.() ?? true) &&
    !listener.intentionallyClosed &&
    listener.conversationRuntimes.get(scopedRuntime.key) === scopedRuntime &&
    (!params.socket || connection?.writer === params.socket) &&
    (!connection ||
      (listener.connections.get(connectionId) === connection &&
        !connection.cancellation.signal.aborted));
  while (scopedRuntime.applyingInputSettings)
    await scopedRuntime.applyingInputSettings.catch(() => {});
  const teleportId = payload.teleport_id;
  if (!connectionIsCurrent()) {
    acknowledgeInput(false, "Teleport continuation is no longer current");
    return;
  }
  const superseded = (): boolean =>
    isInboundTeleportExpected(scopedRuntime) &&
    scopedRuntime.expectedTeleportId !== teleportId;
  if (superseded()) {
    acknowledgeInput(false, HANDOFF_MISMATCH);
    return;
  }
  const admission = reserveAdmittedInput(
    scopedRuntime,
    teleportInputIdentity(teleportId),
  );
  if (admission.kind === "duplicate") {
    params.subscribeToScope?.();
    await acknowledgeInput(
      true,
      undefined,
      admission.disposition,
      "refresh",
      () =>
        hasLiveAcceptedInputOwnerWithOriginatorRetirement(
          scopedRuntime,
          teleportInputIdentity(teleportId),
        ),
    );
    return;
  }
  if (admission.kind === "full") {
    acknowledgeInput(
      false,
      admission.reason ?? "Stable input ledger is at capacity",
    );
    return;
  }
  const reservation =
    admission.kind === "reserved" ? admission.reservation : undefined;
  try {
    if (expectedId && expectedId !== scopedRuntime.expectedTeleportId) {
      rollbackInputDisposition(scopedRuntime, reservation);
      acknowledgeInput(false, "Expected teleport changed during admission");
      return;
    }
    if (busyOnArrival || scopedRuntime.turnLifecycle.kind !== "idle") {
      rollbackInputDisposition(scopedRuntime, reservation);
      acknowledgeInput(false, "Destination runtime is already processing");
      return;
    }
    clearPriorReadyTeleports({
      listener,
      agentId,
      conversationId,
      currentTeleportId: teleportId,
    });
    const continuation = payload.continuation;
    const identity = teleportInputIdentity(teleportId);
    const continuationInput = {
      type: "message" as const,
      connectionId,
      agentId,
      conversationId,
      ...(continuation?.routing_contexts && {
        routingContexts: continuation.routing_contexts,
      }),
      clientPreferences: payload.client_preferences,
      ...(params.originatorSuperRunId
        ? { mcpOriginatorSuperRunId: params.originatorSuperRunId }
        : {}),
      messages: buildTeleportContinuationMessages({
        teleportId,
        approvals: payload.continuation?.approvals,
      }),
      durableInputIdentities: [identity],
      ...(payload.continuation?.terminal_consumer_ids?.length
        ? {
            terminalConsumerIds: [
              ...new Set(payload.continuation.terminal_consumer_ids),
            ],
          }
        : {}),
    };
    const finish = (
      committed: boolean,
      dispatch: typeof params.runDetachedListenerTask,
    ): void | Promise<void> => {
      if (!committed) {
        rollbackInputDisposition(scopedRuntime, reservation);
        acknowledgeInput(
          false,
          "Stable input disposition could not be persisted",
        );
        return;
      }
      return afterInputCommit(listener, scopedRuntime.key, async () => {
        if (
          !connectionIsCurrent() ||
          superseded() ||
          scopedRuntime.turnLifecycle.kind !== "idle"
        ) {
          if (!forgetQueuedInputDisposition(scopedRuntime, identity))
            throw new Error("Superseded teleport input could not be withdrawn");
          return afterInputCommit(listener, scopedRuntime.key, () =>
            acknowledgeInput(false, HANDOFF_MISMATCH),
          );
        }
        clearExpectedInboundTeleport(scopedRuntime);
        const transport =
          params.socket ?? getOrCreateProcessTransport(listener);
        const lease =
          continuation?.runtime_settings || continuation?.external_tools
            ? scopedRuntime.turnLifecycle.begin({
                origin: "message",
                workingDirectory: getConversationWorkingDirectory(
                  listener,
                  agentId,
                  conversationId,
                ),
                routingContexts: continuation.routing_contexts,
              })
            : undefined;
        if (lease && continuation) {
          scopedRuntime.activeConnectionId = connectionId;
          const assertTurnOwner = () => {
            if (
              !connectionIsCurrent() ||
              !scopedRuntime.turnLifecycle.isCurrent(lease) ||
              lease.signal.aborted
            )
              throw new Error("Teleport continuation lost its turn owner");
          };
          try {
            const applying = restoreInputRuntimeState(
              scopedRuntime,
              connectionId,
              transport,
              continuation,
              assertTurnOwner,
              true,
            );
            if (applying) await applying;
            assertTurnOwner();
            scopedRuntime.turnLifecycle.setWorkingDirectory(
              lease,
              getConversationWorkingDirectory(
                listener,
                agentId,
                conversationId,
              ),
            );
          } catch (error) {
            if (connectionIsCurrent()) params.subscribeToScope?.();
            await acknowledgeInput(true, undefined, "started", "refresh");
            finishListenerTurn(scopedRuntime, lease, {
              agentId,
              conversationId,
              socket: transport,
              turnId: lease.id,
              stopReason: lease.signal.aborted ? "cancelled" : "error",
              error: error instanceof Error ? error.message : String(error),
              durableInputIdentities: [identity],
              terminalConsumerIds: continuationInput.terminalConsumerIds,
            });
            return;
          }
        }
        params.subscribeToScope?.();
        const ack = waitForOutput(
          acknowledgeInput(true, undefined, "started", "refresh"),
        );
        dispatch("teleport_continue", async () => {
          if (ack) await ack;
          if (listener.intentionallyClosed) return;
          await params.processIncomingMessage(
            continuationInput,
            getOrCreateProcessTransport(listener),
            scopedRuntime,
            params.onStatusChange,
            connectionId,
            undefined,
            lease,
          );
        });
        return ack;
      });
    };
    return withDirectInputHandoff(
      scopedRuntime,
      reservation,
      params.runDetachedListenerTask,
      (dispatch) => {
        const pending = commitAdmittedInput(
          scopedRuntime,
          reservation,
          "started",
          { incoming: continuationInput },
          params.commitDisposition,
        );
        return typeof pending === "boolean"
          ? finish(pending, dispatch)
          : pending.then((committed) => finish(committed, dispatch));
      },
    );
  } catch (error) {
    rollbackInputDisposition(scopedRuntime, reservation);
    throw error;
  }
}
