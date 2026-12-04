import type { ApprovalCreate } from "@letta-ai/letta-client/resources/agents/messages";
import { gateMcpOriginatorDeliveryAdmission } from "@/agent/mcp-originator-tokens";
import type { InputCommand } from "@/types/protocol_v2";
import { scheduleDurableQueueRestore } from "@/websocket/listener/conversation-runtime";
import {
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getConversationRuntimeKey,
} from "@/websocket/listener/runtime";
import {
  afterInputCommit,
  inputConnectionGuard,
  serializeInputAdmission,
} from "@/websocket/listener/state/input-output";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerConnectionId,
} from "@/websocket/listener/types";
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
import {
  commitAdmittedInput,
  forgetQueuedInputDisposition,
  getInputDisposition,
  ordinaryInputIdentity,
  reserveAdmittedInput,
} from "./input-disposition";
import { rollbackInputDisposition } from "./input-disposition-rollback";
import { restoreInputRuntimeState } from "./input-runtime-state";
import type { MessageRouterParams } from "./message-router-types";
import { logV2Command } from "./protocol-logging";
import { scheduleQueuePump, shouldQueueInboundMessage } from "./queue";
import { holdQueuedInputHandoff } from "./queued-input-handoff";
import { emitLoopErrorNotice } from "./recoverable-notices";
import { validateResponseFormat } from "./structured-output";
import { isRuntimeTeleportPending } from "./teleport";
import { admitTeleportContinueInput } from "./teleport-continue-input";

export interface InputFrameRouterDeps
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
  subscribeToScope?: () => void;
  connectionId: ListenerConnectionId;
  parsed: InputCommand;
  frameBytes: number;
  processIncomingMessage: NonNullable<
    MessageRouterParams["processIncomingMessage"]
  >;
}

const admissions = new WeakMap<
  InputFrameRouterDeps["runtime"],
  Map<string, Promise<void>>
>();

function routeLegacyInputFrame(deps: InputFrameRouterDeps): Promise<void> {
  const { runtime, parsed, connectionId } = deps;
  const scope = getConversationRuntimeKey(
    parsed.runtime.agent_id,
    parsed.runtime.conversation_id,
  );
  const current = inputConnectionGuard(runtime, connectionId);
  const admit = () =>
    current() ? routeScopedInputFrame(deps, scope, current) : Promise.resolve();
  let scopes = admissions.get(runtime);
  if (!scopes) {
    if (!parsed.super_run_id) return admit();
    scopes = new Map();
    admissions.set(runtime, scopes);
  }
  const previous = scopes.get(scope);
  if (!previous && !parsed.super_run_id) return admit();
  const result = previous ? previous.then(admit, admit) : admit();
  scopes.set(scope, result);
  return result.finally(() => {
    if (scopes.get(scope) === result) {
      scopes.delete(scope);
      if (!scopes.size) admissions.delete(runtime);
    }
  });
}

export async function routeInputFrame(
  deps: InputFrameRouterDeps,
): Promise<void> {
  const key = getConversationRuntimeKey(
    deps.parsed.runtime.agent_id,
    deps.parsed.runtime.conversation_id,
  );
  if (!deps.runtime.acceptedInputDispositionLedger?.journal)
    return routeLegacyInputFrame(deps);
  const current = inputConnectionGuard(deps.runtime, deps.connectionId);
  if (
    deps.parsed.payload.kind !== "create_message" &&
    deps.parsed.payload.kind !== "teleport_continue"
  ) {
    if (current()) await routeScopedInputFrame(deps, key, current);
    return;
  }
  return serializeInputAdmission(
    deps.runtime,
    key,
    deps.frameBytes,
    async () => {
      if (!current()) return;
      const { agent_id, conversation_id } = deps.parsed.runtime;
      const scoped = deps.getOrCreateScopedRuntime(
        deps.runtime,
        agent_id,
        conversation_id,
      );
      scoped.pendingInboundDispatches++;
      try {
        await routeScopedInputFrame(deps, key, current, scoped);
      } finally {
        scoped.pendingInboundDispatches--;
        evictConversationRuntimeIfIdle(scoped);
      }
    },
  );
}

async function routeScopedInputFrame(
  deps: InputFrameRouterDeps,
  key: string,
  current: () => boolean,
  pinnedRuntime?: ConversationRuntime,
): Promise<void> {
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
  let ackExtras: InputAckExtras | undefined;
  const gate = (send: () => void) =>
    afterInputCommit(runtime, key, send, current);
  const acknowledgeInput = (...args: InputAckArgs): void | Promise<void> => {
    if (runtime.acceptedInputDispositionLedger?.journal?.store.failed) return;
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
  const gateInputOriginatorAdmission = async (): Promise<boolean> => {
    if (ackExtras?.preGated !== undefined || ackExtras?.abortReason)
      return true;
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
    ackExtras =
      verdict.verdict === "denied_permanent"
        ? { abortReason: MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON }
        : { preGated: verdict.delivery ?? null };
    return true;
  };
  const rejectPermanentlyDeniedInput = (): boolean => {
    if (!ackExtras?.abortReason) return false;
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
      socket,
      subscribeToScope: deps.subscribeToScope,
      connectionIsCurrent: current,
      listener: runtime,
      scopedRuntime:
        pinnedRuntime ??
        getOrCreateScopedRuntime(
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

  while (scopedRuntime.applyingInputSettings)
    await scopedRuntime.applyingInputSettings.catch(() => {});
  if (!current() || runtime !== getActiveRuntime()) return;
  if (inputPayload.runtime_settings || inputPayload.external_tools) {
    if (
      parsed.super_run_id &&
      (!(await gateInputOriginatorAdmission()) ||
        rejectPermanentlyDeniedInput())
    )
      return;
    try {
      const applying = restoreInputRuntimeState(
        scopedRuntime,
        connectionId,
        socket,
        inputPayload,
        () => {
          if (!current() || runtime !== getActiveRuntime())
            throw new Error("Input connection is no longer current");
        },
      );
      if (applying) await applying;
    } catch (error) {
      acknowledgeInput(
        false,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
  }

  if (!current() || runtime !== getActiveRuntime()) return;
  deps.subscribeToScope?.();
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
      getInboundAdmissionId(stampedIncoming, runtime),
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
    const existing = disposition();
    if (existing) {
      await acknowledgeAdmissionDuplicate(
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
    const admission = reserveAdmittedInput(scopedRuntime, identity);
    if (admission.kind === "duplicate") {
      await acknowledgeAdmissionDuplicate(
        ackTransport,
        scopedRuntime,
        identity,
        admission.disposition,
        ackExtras,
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
    const durableIncoming = identity
      ? { ...stampedIncoming, durableInputIdentities: [identity] }
      : stampedIncoming;
    const releaseHandoff = holdQueuedInputHandoff(scopedRuntime, reservation);
    try {
      let committed: boolean;
      try {
        const pending = commitAdmittedInput(
          scopedRuntime,
          reservation,
          "queued",
          {
            incoming: durableIncoming,
            actingUserId: parsed.runtime.acting_user_id,
          },
        );
        committed = typeof pending === "boolean" ? pending : await pending;
      } finally {
        releaseHandoff();
      }
      if (committed && runtime.acceptedInputDispositionLedger?.journal) {
        if (runtime.intentionallyClosed) return;
        if (!current()) {
          scheduleDurableQueueRestore(runtime, false, scopedRuntime);
          return;
        }
      }
      let enqueued = false;
      try {
        enqueued =
          committed &&
          enqueueInboundUserMessage(
            scopedRuntime,
            durableIncoming,
            parsed.runtime.acting_user_id,
          );
      } catch (error) {
        if (committed) forgetQueuedInputDisposition(scopedRuntime, identity);
        throw error;
      }
      const durablyAccepted = committed && enqueued;
      if (durablyAccepted) {
        scheduleQueuePump(scopedRuntime, socket, opts, processQueuedTurn);
      } else if (committed) {
        const forgotten = forgetQueuedInputDisposition(scopedRuntime, identity);
        if (runtime.acceptedInputDispositionLedger?.journal) {
          if (!forgotten)
            scheduleDurableQueueRestore(runtime, false, scopedRuntime);
          await gate(() =>
            acknowledgeInput(
              !forgotten,
              forgotten ? "Input was rejected by the queue" : undefined,
              forgotten ? undefined : "queued",
            ),
          );
          return;
        }
      } else {
        rollbackInputDisposition(scopedRuntime, reservation);
      }
      await acknowledgeInput(
        durablyAccepted,
        durablyAccepted
          ? undefined
          : "Input was rejected by the queue or durable ledger",
        durablyAccepted ? "queued" : undefined,
      );
    } catch (error) {
      rollbackInputDisposition(scopedRuntime, reservation);
      throw error;
    }
    return;
  }

  if (
    parsed.super_run_id &&
    (!(await gateInputOriginatorAdmission()) || rejectPermanentlyDeniedInput())
  )
    return;
  dispatchNonContentMessage(incoming);
  return;
}
