import type { ApprovalCreate } from "@letta-ai/letta-client/resources/agents/messages";
import { gateMcpOriginatorDeliveryAdmission } from "@/agent/mcp-originator-tokens";
import type { InputCommand } from "@/types/protocol_v2";
import {
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getConversationRuntimeKey,
} from "@/websocket/listener/runtime";
import {
  InputBacklogFullError,
  inputConnectionGuard,
  serializeInputAdmission,
} from "@/websocket/listener/state/input-output";
import type {
  ConversationRuntime,
  IncomingMessage,
  InputBatchEnvelope,
  ListenerConnectionId,
} from "@/websocket/listener/types";
import { inlineToolOwner } from "./connection";
import { supportsTurnRecoveryOwner } from "./identity";
import {
  createIncomingMessage,
  dispatchInboundMessageWhenReady,
} from "./inbound-dispatch";
import {
  enqueueInboundUserMessage,
  getInboundAdmissionId,
} from "./inbound-queue";
import {
  acknowledgeAdmissionDuplicate,
  acknowledgeInputFrame,
  type InputAckArgs,
  type InputAckExtras,
  MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON,
} from "./input-ack";
import { type PreparedAdmission, prepareInputBatch } from "./input-batch";
import {
  commitInputDisposition,
  forgetQueuedInputDisposition,
  getInputDisposition,
  ordinaryInputIdentity,
  reserveInputDisposition,
} from "./input-disposition";
import { rollbackInputDisposition } from "./input-disposition-rollback";

import type { MessageRouterParams } from "./message-router-types";
import { logV2Command } from "./protocol-logging";
import { scheduleQueuePump, shouldQueueInboundMessage } from "./queue";
import { emitLoopErrorNotice } from "./recoverable-notices";
import { validateResponseFormat } from "./structured-output";
import { isRuntimeTeleportPending } from "./teleport";
import { admitTeleportContinueInput } from "./teleport-continue-input";
import { commandRejection } from "./wire-json";

export interface InputFrameRouterDeps<T = InputCommand>
  extends Pick<
    MessageRouterParams,
    | "runtime"
    | "socket"
    | "opts"
    | "processQueuedTurn"
    | "getOrCreateScopedRuntime"
    | "handleApprovalResponseInput"
    | "stampInboundUserMessageOtids"
    | "safeSocketSend"
    | "runDetachedListenerTask"
    | "trackListenerError"
  > {
  connectionId: ListenerConnectionId;
  parsed: T;
  frameBytes: number;
  processIncomingMessage: NonNullable<
    MessageRouterParams["processIncomingMessage"]
  >;
}

export async function routeInputFrame(
  deps: InputFrameRouterDeps<InputCommand | InputBatchEnvelope>,
): Promise<void> {
  const { parsed } = deps;
  const key = getConversationRuntimeKey(
    parsed.runtime.agent_id,
    parsed.runtime.conversation_id,
  );
  const current = inputConnectionGuard(deps.runtime, deps.connectionId);
  if (parsed.type === "input" && parsed.payload.kind !== "create_message") {
    if (current()) await prepareInputFrame({ ...deps, parsed }, current);
    return;
  }
  return serializeInputAdmission(
    deps.runtime,
    key,
    deps.frameBytes,
    async () => {
      if (!current()) return;
      const { agent_id, conversation_id } = parsed.runtime;
      const scoped = deps.getOrCreateScopedRuntime(
        deps.runtime,
        agent_id,
        conversation_id,
      );
      scoped.pendingInboundDispatches++;
      try {
        const active = () => current() && getActiveRuntime() === deps.runtime;
        const prepare = (
          input: InputCommand,
          onResult?: InputAckExtras["onResult"],
        ) =>
          prepareInputFrame(
            { ...deps, parsed: input },
            active,
            scoped,
            onResult,
          );
        const commit =
          parsed.type === "input_batch"
            ? await prepareInputBatch(parsed, prepare, active, deps)
            : await prepare(parsed);
        if (active() && commit?.()) {
          scheduleQueuePump(
            scoped,
            deps.socket,
            deps.opts,
            deps.processQueuedTurn,
          );
        }
      } finally {
        scoped.pendingInboundDispatches--;
        evictConversationRuntimeIfIdle(scoped);
      }
    },
    parsed.type === "input_batch" ? Math.max(1, parsed.inputs.length) : 1,
  ).catch((error) => {
    if (!(error instanceof InputBacklogFullError)) throw error;
    if (!current() || !parsed.request_id) return;
    deps.safeSocketSend(
      deps.socket,
      {
        ...commandRejection(parsed.type),
        request_id: parsed.request_id,
        runtime: parsed.runtime,
        retryable: true,
        error: error.message,
      },
      "input_admission_backlog",
      "input",
    );
  });
}

async function prepareInputFrame(
  deps: InputFrameRouterDeps,
  current: () => boolean,
  pinnedRuntime?: ConversationRuntime,
  onResult?: InputAckExtras["onResult"],
): Promise<PreparedAdmission | undefined> {
  const {
    runtime,
    socket,
    connectionId,
    opts,
    parsed,
    processQueuedTurn,
    getOrCreateScopedRuntime,
    handleApprovalResponseInput,
    stampInboundUserMessageOtids,
    safeSocketSend,
    runDetachedListenerTask,
    trackListenerError,
    processIncomingMessage,
  } = deps;
  const ackExtras: InputAckExtras = { onResult };
  const gate = (send: () => void) => (current() ? send() : undefined);
  const acknowledgeInput = (...args: InputAckArgs): void | Promise<void> => {
    return acknowledgeInputFrame(
      safeSocketSend,
      socket,
      parsed,
      args[0],
      args[1],
      args[2],
      args[3],
      args[4],
      { ...ackExtras, gate },
    );
  };
  const ackTransport = { safeSocketSend, socket, frame: parsed, gate };
  if (runtime !== getActiveRuntime() || runtime.intentionallyClosed) {
    logV2Command(opts, "Dropping input: runtime mismatch or closed");
    acknowledgeInput(false, "Runtime is no longer active");
    return;
  }
  if (
    parsed.recovery_owner === "sync" &&
    (!supportsTurnRecoveryOwner(runtime) ||
      connectionId !== runtime.connectionId ||
      !parsed.runtime.agent_id ||
      parsed.payload.kind !== "create_message")
  ) {
    acknowledgeInput(
      false,
      "Sync recovery requires a new turn on the paired listener",
    );
    return;
  }
  const gateInputOriginatorAdmission = async (): Promise<boolean> => {
    const verdict = await gateMcpOriginatorDeliveryAdmission(parsed);
    if (
      runtime !== getActiveRuntime() ||
      runtime.intentionallyClosed ||
      !current()
    )
      return false;
    if (verdict.verdict === "denied_retryable") {
      console.error(
        "[message-router] originator admission is retryable-denied; leaving the input uncommitted and unacked so Cloud redelivers",
      );
      return false;
    }
    if (verdict.verdict === "denied_permanent")
      ackExtras.abortReason = MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON;
    else ackExtras.preGated = verdict.delivery ?? null;
    return true;
  };
  const rejectPermanentlyDeniedInput = (): boolean => {
    if (!ackExtras.abortReason) return false;
    console.error(
      "[message-router] originator admission is permanently denied; rejecting the input without committing work",
    );
    acknowledgeInput(
      false,
      "Originator authority for this input was permanently rejected",
    );
    return true;
  };
  if (parsed.payload.kind === "teleport_continue") {
    const teleportAgentId = parsed.runtime.agent_id;
    if (!teleportAgentId) {
      acknowledgeInput(false, "Teleport requires an agent-backed runtime");
      return;
    }
    if (
      parsed.super_run_id &&
      (!(await gateInputOriginatorAdmission()) ||
        rejectPermanentlyDeniedInput())
    )
      return;
    await admitTeleportContinueInput({
      listener: runtime,
      scopedRuntime: getOrCreateScopedRuntime(
        runtime,
        parsed.runtime.agent_id,
        parsed.runtime.conversation_id,
      ),
      connectionId,
      agentId: teleportAgentId,
      conversationId: parsed.runtime.conversation_id,
      payload: parsed.payload,
      originatorSuperRunId: parsed.super_run_id,
      onStatusChange: opts.onStatusChange,
      acknowledgeInput,
      runDetachedListenerTask,
      processIncomingMessage,
    });
    return;
  }
  if (parsed.payload.kind === "approval_response") {
    if (parsed.super_run_id && !(await gateInputOriginatorAdmission())) return;
    const handled = await handleApprovalResponseInput(runtime, {
      runtime: parsed.runtime,
      response: parsed.payload,
      connectionId,
      socket,
      opts: {
        onStatusChange: opts.onStatusChange,
        connectionId: opts.connectionId,
      },
      processQueuedTurn,
    });
    await acknowledgeInput(
      handled,
      handled ? undefined : "Approval request is no longer pending",
    );
    return;
  }
  const inputPayload = parsed.payload;
  if (inputPayload.kind !== "create_message") {
    emitLoopErrorNotice(socket, runtime, {
      message: `Unsupported input payload kind: ${String((inputPayload as { kind?: unknown }).kind)}`,
      stopReason: "error",
      isTerminal: false,
      agentId: parsed.runtime.agent_id,
      conversationId: parsed.runtime.conversation_id,
    });
    acknowledgeInput(false, "Unsupported input payload kind");
    return;
  }
  const error = validateResponseFormat(inputPayload.response_format);
  if (error) {
    acknowledgeInput(false, error);
    return;
  }
  const incoming = createIncomingMessage(
    parsed.runtime,
    inputPayload,
    connectionId,
    parsed,
  );
  if (incoming.externalTools)
    incoming.inlineToolOwner = inlineToolOwner(runtime, connectionId);
  const hasApprovalPayload = incoming.messages.some(
    (payload): payload is ApprovalCreate =>
      "type" in payload && payload.type === "approval",
  );
  if (hasApprovalPayload) {
    emitLoopErrorNotice(socket, runtime, {
      message:
        "Protocol violation: approval payloads are not allowed in input.kind=create_message. Use input.kind=approval_response.",
      stopReason: "error",
      isTerminal: false,
      agentId: parsed.runtime.agent_id,
      conversationId: parsed.runtime.conversation_id,
    });
    acknowledgeInput(false, "Approval payloads require approval_response");
    return;
  }

  const scopedRuntime =
    pinnedRuntime ??
    getOrCreateScopedRuntime(
      runtime,
      incoming.agentId,
      incoming.conversationId,
    );

  const dispatchNonContentMessage = (
    nonContentIncoming: IncomingMessage,
  ): void => {
    dispatchInboundMessageWhenReady({
      listener: runtime,
      runtime: scopedRuntime,
      incoming: nonContentIncoming,
      socket,
      options: opts,
      processQueuedTurn,
      processIncomingMessage,
      actingUserId: parsed.runtime.acting_user_id,
      trackListenerError,
      onInputAccepted: (result) =>
        acknowledgeInput(
          result.accepted,
          result.accepted ? undefined : "Input was rejected by the queue",
          result.disposition,
          result.duplicate ? "refresh" : undefined,
          result.mayRecreateOwner,
        ),
    });
  };

  if (shouldQueueInboundMessage(incoming)) {
    const stampedIncoming = stampInboundUserMessageOtids(incoming);
    const identity = ordinaryInputIdentity(
      getInboundAdmissionId(stampedIncoming),
    );
    const disposition = () => getInputDisposition(scopedRuntime, identity);
    const switching = () =>
      isRuntimeTeleportPending(
        runtime,
        scopedRuntime.agentId,
        scopedRuntime.conversationId,
      );
    if (switching() && !disposition()) {
      acknowledgeInput(false, "Conversation is switching computers");
      return;
    }
    if (parsed.super_run_id && !(await gateInputOriginatorAdmission())) return;
    return () => {
      const existing = disposition();
      if (existing) {
        acknowledgeAdmissionDuplicate(
          ackTransport,
          scopedRuntime,
          identity,
          existing,
          ackExtras,
        );
        return;
      }
      if (rejectPermanentlyDeniedInput()) return;
      if (switching()) {
        acknowledgeInput(false, "Conversation is switching computers");
        return;
      }
      if (scopedRuntime.queueRuntime.isFull) {
        ackExtras.retryable = true;
        acknowledgeInput(
          false,
          "Input queue is at capacity. Retry this request.",
        );
        return;
      }
      const admission = reserveInputDisposition(scopedRuntime, identity);
      if (admission.kind === "duplicate") {
        acknowledgeAdmissionDuplicate(
          ackTransport,
          scopedRuntime,
          identity,
          admission.disposition,
          ackExtras,
        );
        return;
      }
      if (admission.kind === "full") {
        ackExtras.retryable = true;
        acknowledgeInput(
          false,
          admission.reason ?? "Stable input ledger is at capacity",
        );
        return;
      }
      const reservation =
        admission.kind === "reserved" ? admission.reservation : undefined;
      const queuedIncoming = identity
        ? { ...stampedIncoming, inputIdentities: [identity] }
        : stampedIncoming;
      try {
        const committed = commitInputDisposition(
          scopedRuntime,
          reservation,
          "queued",
          {
            incoming: queuedIncoming,
            actingUserId: parsed.runtime.acting_user_id,
          },
        );
        let enqueued = false;
        try {
          enqueued =
            committed &&
            enqueueInboundUserMessage(
              scopedRuntime,
              queuedIncoming,
              parsed.runtime.acting_user_id,
            );
        } catch (error) {
          if (committed) forgetQueuedInputDisposition(scopedRuntime, identity);
          throw error;
        }
        const accepted = committed && enqueued;
        if (!accepted) {
          if (committed) forgetQueuedInputDisposition(scopedRuntime, identity);
          else rollbackInputDisposition(scopedRuntime, reservation);
        }
        acknowledgeInput(
          accepted,
          accepted ? undefined : "Input was rejected by the queue",
          accepted ? "queued" : undefined,
        );
        return accepted;
      } catch (error) {
        rollbackInputDisposition(scopedRuntime, reservation);
        throw error;
      }
    };
  }

  if (
    parsed.super_run_id &&
    (!(await gateInputOriginatorAdmission()) || rejectPermanentlyDeniedInput())
  )
    return;
  dispatchNonContentMessage(incoming);
  return;
}
