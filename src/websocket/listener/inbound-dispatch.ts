import { readMcpOriginatorDelivery } from "@/agent/mcp-originator-tokens";
import type { TurnRecoveryOwner } from "@/types/input-command";
import type { InputCreateMessagePayload } from "@/types/protocol_v2";
import type { ConversationRuntimeScope } from "@/types/runtime-scope";
import { debugLog, isDebugEnabled } from "@/utils/debug";
import { stampInboundUserMessageOtids } from "@/websocket/listener/inbound-runtime-scope";
import { afterInputCommit } from "@/websocket/listener/state/input-output";
import { getOrCreateProcessTransport } from "./connection";
import {
  enqueueInboundUserMessage,
  getInboundAdmissionId,
} from "./inbound-queue";
import {
  commitAdmittedInput,
  forgetQueuedInputDisposition,
  ordinaryInputIdentity,
  reserveAdmittedInput,
} from "./input-disposition";
import {
  attachTerminalConsumerToLiveAcceptedInput,
  hasLiveAcceptedInputOwner,
} from "./input-disposition-ownership";
import { rollbackInputDisposition } from "./input-disposition-rollback";
import { scheduleQueuePump, shouldQueueInboundMessage } from "./queue";
import { holdQueuedInputHandoff } from "./queued-input-handoff";
import {
  emitListenerStatus,
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
} from "./runtime";
import { isRuntimeTeleportPending } from "./teleport";
import { inputRequestId } from "./timing";
import type { ListenerTransport } from "./transport";
import type { handleIncomingMessage } from "./turn";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerConnectionId,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

export function createIncomingMessage(
  scope: ConversationRuntimeScope,
  payload: InputCreateMessagePayload,
  connectionId?: ListenerConnectionId,
  frame?: {
    recovery_owner?: TurnRecoveryOwner;
    request_id?: string;
    terminal_consumer_id?: string | null;
    super_run_id?: unknown;
    mcp_originator_token?: unknown;
    mcp_originator_generation?: unknown;
  },
): IncomingMessage {
  const mcpOriginator = readMcpOriginatorDelivery(frame);
  const terminalConsumerId = frame?.terminal_consumer_id ?? undefined;
  if (Object.hasOwn(payload, "external_tool_scope_ids")) {
    debugLog("Listen", "Ignoring deprecated external_tool_scope_ids");
  }
  return {
    type: "message",
    receivedAt: Date.now(),
    ...(frame?.request_id ? { [inputRequestId]: frame.request_id } : {}),
    connectionId,
    agentId: scope.agent_id,
    conversationId: scope.conversation_id,
    recoveryOwner: frame?.recovery_owner,
    externalTools: payload.external_tools,
    clientToolAllowlist: payload.client_tool_allowlist,
    clientToolset: payload.client_toolset,
    clientPreferences: payload.client_preferences,
    excludeInteractiveTools: payload.exclude_interactive_tools,
    responseFormat: payload.response_format,
    imageFailureMode: payload.image_failure_mode,
    ...(terminalConsumerId
      ? { terminalConsumerIds: [terminalConsumerId] }
      : {}),
    ...(mcpOriginator.superRunId
      ? { mcpOriginatorSuperRunId: mcpOriginator.superRunId }
      : {}),
    ...(mcpOriginator.superRunId
      ? { mcpOriginatorTokenPresent: Boolean(mcpOriginator.token) }
      : {}),
    messages: payload.messages,
  };
}

export function dispatchInboundMessageWhenReady(params: {
  listener: ListenerRuntime;
  runtime: ConversationRuntime;
  incoming: IncomingMessage;
  socket: ListenerTransport;
  options: StartListenerOptions;
  processQueuedTurn: ProcessQueuedTurn;
  processIncomingMessage: typeof handleIncomingMessage;
  actingUserId?: string;
  trackListenerError: (
    errorType: string,
    error: unknown,
    context: string,
  ) => void;
  onInputAccepted?: (result: {
    accepted: boolean;
    disposition?: "started" | "queued";
    duplicate?: boolean;
    mayRecreateOwner?: () => boolean;
  }) => void;
  forgetQueuedInput?: typeof forgetQueuedInputDisposition;
  enqueueInput?: typeof enqueueInboundUserMessage;
}): void {
  const {
    listener,
    runtime,
    incoming: rawInput,
    socket,
    options,
    processQueuedTurn,
    processIncomingMessage,
    actingUserId,
    trackListenerError,
    onInputAccepted,
    forgetQueuedInput = forgetQueuedInputDisposition,
    enqueueInput = enqueueInboundUserMessage,
  } = params;
  const incoming = listener.acceptedInputDispositionLedger?.journal
    ? stampInboundUserMessageOtids(rawInput)
    : rawInput;
  const identity = ordinaryInputIdentity(
    getInboundAdmissionId(incoming, listener),
  );
  let inputAcknowledged = false;
  const acknowledgeInput = (result: {
    accepted: boolean;
    disposition?: "started" | "queued";
    duplicate?: boolean;
    mayRecreateOwner?: () => boolean;
  }): void | Promise<void> => {
    if (
      inputAcknowledged ||
      listener.acceptedInputDispositionLedger?.journal?.store.failed
    )
      return;
    inputAcknowledged = true;
    if (
      result.accepted &&
      result.mayRecreateOwner &&
      listener.acceptedInputDispositionLedger?.journal
    ) {
      const attached = result.mayRecreateOwner();
      result.mayRecreateOwner = () =>
        attached && hasLiveAcceptedInputOwner(runtime, identity);
    }
    if (result.accepted)
      return afterInputCommit(listener, runtime.key, () =>
        onInputAccepted?.(result),
      );
    return onInputAccepted?.(result);
  };
  const recoverRetainedQueuedInput = (): void => {
    const retry = () => {
      if (listener !== getActiveRuntime() || listener.intentionallyClosed)
        return;
      try {
        listener.restoreDurableQueuedInputs?.({
          agentId: runtime.agentId,
          conversationId: runtime.conversationId,
        });
        scheduleQueuePump(runtime, socket, options, processQueuedTurn);
      } catch {
        const timer = setTimeout(retry, 1_000);
        timer.unref();
      }
    };
    setImmediate(retry);
  };

  runtime.pendingInboundDispatches += 1;
  runtime.messageQueue = runtime.messageQueue
    .then(async () => {
      if (listener !== getActiveRuntime() || listener.intentionallyClosed) {
        acknowledgeInput({ accepted: false });
        return;
      }
      const admission = reserveAdmittedInput(runtime, identity);
      if (admission.kind === "duplicate") {
        const terminalConsumerId = incoming.terminalConsumerIds?.[0];
        await acknowledgeInput({
          accepted: true,
          disposition: admission.disposition,
          duplicate: true,
          mayRecreateOwner: () =>
            terminalConsumerId
              ? attachTerminalConsumerToLiveAcceptedInput(
                  runtime,
                  identity,
                  terminalConsumerId,
                )
              : hasLiveAcceptedInputOwner(runtime, identity),
        });
        return;
      }
      if (admission.kind === "full") {
        acknowledgeInput({ accepted: false });
        return;
      }
      const reservation =
        admission.kind === "reserved" ? admission.reservation : undefined;
      const attributedIncoming = {
        ...incoming,
        ...(actingUserId && incoming.actingUserId !== actingUserId
          ? { actingUserId }
          : {}),
        ...(identity ? { durableInputIdentities: [identity] } : {}),
      };
      try {
        if (
          isRuntimeTeleportPending(
            listener,
            runtime.agentId,
            runtime.conversationId,
          )
        ) {
          rollbackInputDisposition(runtime, reservation);
          acknowledgeInput({ accepted: false });
          return;
        }
        if (shouldQueueInboundMessage(incoming)) {
          const releaseHandoff = holdQueuedInputHandoff(runtime, reservation);
          let committed: boolean;
          try {
            const pending = commitAdmittedInput(
              runtime,
              reservation,
              "queued",
              { incoming: attributedIncoming, actingUserId },
            );
            committed = typeof pending === "boolean" ? pending : await pending;
          } finally {
            releaseHandoff();
          }
          if (listener.intentionallyClosed) return;
          let accepted = false;
          try {
            accepted =
              committed &&
              enqueueInput(runtime, attributedIncoming, actingUserId);
          } catch (error) {
            if (committed && !forgetQueuedInput(runtime, identity)) {
              recoverRetainedQueuedInput();
              await acknowledgeInput({ accepted: true, disposition: "queued" });
              return;
            }
            throw error;
          }
          const durablyAccepted = committed && accepted;
          if (!durablyAccepted) {
            if (committed) {
              if (!forgetQueuedInput(runtime, identity)) {
                recoverRetainedQueuedInput();
                await acknowledgeInput({
                  accepted: true,
                  disposition: "queued",
                });
                return;
              }
            } else {
              rollbackInputDisposition(runtime, reservation);
            }
          }
          const reply = () =>
            acknowledgeInput({
              accepted: durablyAccepted,
              ...(durablyAccepted ? { disposition: "queued" } : {}),
            });
          if (committed && !durablyAccepted)
            await afterInputCommit(listener, runtime.key, reply);
          else await reply();
          if (durablyAccepted) {
            scheduleQueuePump(runtime, socket, options, processQueuedTurn);
          }
          return;
        }

        emitListenerStatus(
          listener,
          options.onStatusChange,
          options.connectionId,
        );
        const pending = commitAdmittedInput(runtime, reservation, "started", {
          incoming: attributedIncoming,
          actingUserId,
        });
        if (!(typeof pending === "boolean" ? pending : await pending)) {
          rollbackInputDisposition(runtime, reservation);
          acknowledgeInput({ accepted: false });
          return;
        }
        const ack = acknowledgeInput({
          accepted: true,
          disposition: "started",
        });
        if (ack) await ack;
        if (listener.intentionallyClosed) return;
        await processIncomingMessage(
          attributedIncoming,
          getOrCreateProcessTransport(listener),
          runtime,
          options.onStatusChange,
          options.connectionId,
        );
        emitListenerStatus(
          listener,
          options.onStatusChange,
          options.connectionId,
        );
        if (
          runtime.queueRuntime.length > 0 ||
          runtime.queuePumpScheduled ||
          runtime.queuePumpActive
        ) {
          scheduleQueuePump(runtime, socket, options, processQueuedTurn);
        }
      } catch (error) {
        rollbackInputDisposition(runtime, reservation);
        throw error;
      }
    })
    .catch((error: unknown) => {
      try {
        acknowledgeInput({ accepted: false });
      } catch (acknowledgementError) {
        trackListenerError(
          "listener_input_acknowledgement_failed",
          acknowledgementError,
          "listener_message_queue",
        );
      }
      trackListenerError(
        "listener_queued_input_failed",
        error,
        "listener_message_queue",
      );
      if (isDebugEnabled()) {
        console.error("[Listen] Error handling queued input:", error);
      }
      try {
        emitListenerStatus(
          listener,
          options.onStatusChange,
          options.connectionId,
        );
      } catch (statusError) {
        trackListenerError(
          "listener_status_callback_failed",
          statusError,
          "listener_message_queue",
        );
      }
      try {
        scheduleQueuePump(runtime, socket, options, processQueuedTurn);
      } catch (queuePumpError) {
        trackListenerError(
          "listener_queue_pump_schedule_failed",
          queuePumpError,
          "listener_message_queue",
        );
      }
    })
    .finally(() => {
      runtime.pendingInboundDispatches -= 1;
      evictConversationRuntimeIfIdle(runtime);
    });
}
