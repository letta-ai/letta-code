import type {
  InputAdmissionResult,
  InputBatchAcceptedResponseMessage,
  InputBatchResult,
  InputCommand,
} from "@/types/input-command";
import type { MessageRouterParams } from "./message-router-types";
import { isInputCommand } from "./protocol-inbound";
import { isObjectRecord } from "./protocol-validation";
import type { InputBatchEnvelope } from "./types";

export type PreparedAdmission = () => boolean | undefined;

function isBatchInput(
  input: unknown,
  scope: InputBatchEnvelope["runtime"],
): input is InputCommand {
  return (
    isInputCommand(input) &&
    input.runtime.agent_id === scope.agent_id &&
    input.runtime.conversation_id === scope.conversation_id &&
    (input.runtime.acting_user_id === undefined ||
      typeof input.runtime.acting_user_id === "string") &&
    input.payload.kind === "create_message" &&
    input.payload.messages.length > 0 &&
    input.payload.messages.every(
      (message) =>
        isObjectRecord(message) &&
        (message.type == null || message.type === "message") &&
        (message.role === "user" ||
          message.role === "assistant" ||
          message.role === "system") &&
        (message.client_message_id === undefined ||
          (typeof message.client_message_id === "string" &&
            message.client_message_id.length > 0)) &&
        (message.otid == null || typeof message.otid === "string") &&
        (typeof message.content === "string" ||
          (Array.isArray(message.content) &&
            message.content.every(
              (part) => isObjectRecord(part) && typeof part.type === "string",
            ))),
    )
  );
}

export async function prepareInputBatch(
  batch: InputBatchEnvelope,
  prepare: (
    input: InputCommand,
    onResult: (result: InputAdmissionResult) => void,
  ) => Promise<PreparedAdmission | undefined>,
  active: () => boolean,
  {
    safeSocketSend,
    socket,
    trackListenerError,
  }: Pick<
    MessageRouterParams,
    "safeSocketSend" | "socket" | "trackListenerError"
  >,
): Promise<PreparedAdmission | undefined> {
  const results: InputBatchResult[] = [];
  const pending: { commit: PreparedAdmission; result: InputBatchResult }[] = [];
  const failed = (error: unknown, result: InputBatchResult) => {
    result.error = "Input admission failed";
    result.retryable = true;
    trackListenerError(
      "listener_input_batch_item_failed",
      error,
      "input_batch",
    );
  };
  for (const item of batch.inputs) {
    if (!active()) return;
    const result: InputBatchResult = { accepted: false };
    results.push(result);
    if (isObjectRecord(item)) {
      if (typeof item.request_id === "string")
        result.request_id = item.request_id;
      const messages = isObjectRecord(item.payload)
        ? item.payload.messages
        : undefined;
      if (
        Array.isArray(messages) &&
        typeof messages[0]?.client_message_id === "string"
      )
        result.client_message_id = messages[0].client_message_id;
    }
    try {
      if (!isBatchInput(item, batch.runtime)) {
        result.error = "Expected a create_message input for the batch runtime";
        continue;
      }
      const commit = await prepare(item, (ack) => Object.assign(result, ack));
      if (commit) pending.push({ commit, result });
      else if (!result.error) {
        result.error = "Input admission unavailable";
        result.retryable = true;
      }
    } catch (error) {
      failed(error, result);
    }
  }
  return () => {
    let enqueued = false;
    for (const { commit, result } of pending) {
      try {
        if (commit()) enqueued = true;
      } catch (error) {
        failed(error, result);
      }
    }
    safeSocketSend(
      socket,
      {
        type: "input_batch_accepted",
        request_id: batch.request_id,
        runtime: batch.runtime,
        results,
      } satisfies InputBatchAcceptedResponseMessage,
      "input_batch_accepted_response",
      "input_batch",
    );
    return enqueued;
  };
}
