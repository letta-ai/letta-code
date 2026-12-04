import type { DurableLockOwner } from "@/websocket/listener/durable-file-lock";
import { legacyAuthorityQuarantineEntryIsValid } from "@/websocket/listener/input-disposition-validation";
import { getConversationRuntimeKey } from "@/websocket/listener/runtime";
import type {
  AcceptedInputDispositionEntry,
  DurableQueuedInput,
  InputIdentity,
} from "@/websocket/listener/types";
export const ACCEPTED_INPUT_DISPOSITION_TTL_MS = 60 * 60 * 1000;
export const MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE = 4096;
export const MAX_ACCEPTED_INPUT_DISPOSITIONS = 65_536;
export const MAX_DURABLE_QUEUED_INPUT_BYTES = 21 * 1024 * 1024;
export const MAX_INPUT_DISPOSITION_STORE_BYTES = 128 * 1024 * 1024;
export function dispositionKey(
  runtimeKey: string,
  identity: InputIdentity,
): string {
  return JSON.stringify([runtimeKey, identity.domain, identity.id]);
}

export function parseDispositionKey(
  key: string,
): [string, "input" | "teleport", string] {
  const parsed = JSON.parse(key) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    typeof parsed[0] !== "string" ||
    (parsed[1] !== "input" && parsed[1] !== "teleport") ||
    typeof parsed[2] !== "string" ||
    parsed[2].length === 0
  ) {
    throw new Error("Invalid accepted-input disposition key");
  }
  return parsed as [string, "input" | "teleport", string];
}

type ProcessOwner = DurableLockOwner;

export type DurableReservation = ProcessOwner & {
  runtimeKey: string;
  generation: number;
};

export type DurableStore = {
  version: 4;
  nextGeneration: number;
  entries: Record<string, AcceptedInputDispositionEntry>;
  reservations: Record<string, DurableReservation>;
};

export function emptyDurableStore(): DurableStore {
  return { version: 4, nextGeneration: 0, entries: {}, reservations: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateQueuedInput(value: unknown): value is DurableQueuedInput {
  if (!isRecord(value) || !isRecord(value.scope) || !isRecord(value.incoming)) {
    return false;
  }
  return (
    (typeof value.scope.agentId === "string" || value.scope.agentId === null) &&
    typeof value.scope.conversationId === "string" &&
    isRecord(value.identity) &&
    (value.identity.domain === "input" ||
      value.identity.domain === "teleport") &&
    typeof value.identity.id === "string" &&
    value.identity.id.length > 0 &&
    value.incoming.type === "message" &&
    Array.isArray(value.incoming.messages) &&
    (value.actingUserId === undefined || typeof value.actingUserId === "string")
  );
}

export function validateDurableStore(value: unknown): DurableStore {
  if (
    !isRecord(value) ||
    (value.version !== 2 && value.version !== 3 && value.version !== 4) ||
    !Number.isSafeInteger(value.nextGeneration) ||
    (value.nextGeneration as number) < 0 ||
    !isRecord(value.entries) ||
    !isRecord(value.reservations)
  ) {
    throw new Error("Invalid accepted-input disposition store");
  }
  for (const [key, rawEntry] of Object.entries(value.entries)) {
    const [runtimeKey, domain, identityId] = parseDispositionKey(key);
    if (
      !isRecord(rawEntry) ||
      (rawEntry.disposition !== "started" &&
        rawEntry.disposition !== "queued") ||
      typeof rawEntry.acceptedAt !== "number" ||
      typeof rawEntry.expiresAt !== "number" ||
      rawEntry.runtimeKey !== runtimeKey ||
      !Number.isSafeInteger(rawEntry.generation)
    ) {
      throw new Error("Invalid accepted-input disposition entry");
    }
    if (value.version === 2) {
      if (
        rawEntry.queuedInput !== undefined &&
        isRecord(rawEntry.queuedInput)
      ) {
        if (domain !== "input") {
          throw new Error(
            "Legacy replay payload has an invalid identity domain",
          );
        }
        rawEntry.queuedInput.identity = { domain, id: identityId };
        if (isRecord(rawEntry.queuedInput.incoming)) {
          rawEntry.queuedInput.incoming.durableInputIdentities = [
            { domain, id: identityId },
          ];
        }
      } else if (rawEntry.disposition === "started") {
        rawEntry.replayCompleted = true;
      }
    }
    if (rawEntry.queuedInput !== undefined) {
      if (!validateQueuedInput(rawEntry.queuedInput)) {
        throw new Error("Disposition replay payload is invalid");
      }
      const replayInput = rawEntry.queuedInput;
      if (
        getConversationRuntimeKey(
          replayInput.scope.agentId,
          replayInput.scope.conversationId,
        ) !== runtimeKey ||
        getConversationRuntimeKey(
          replayInput.incoming.agentId,
          replayInput.incoming.conversationId,
        ) !== runtimeKey ||
        replayInput.identity.domain !== domain ||
        replayInput.identity.id !== identityId ||
        dispositionKey(runtimeKey, replayInput.identity) !== key ||
        Buffer.byteLength(JSON.stringify(replayInput)) >
          MAX_DURABLE_QUEUED_INPUT_BYTES
      ) {
        throw new Error("Disposition replay payload identity is invalid");
      }
    } else if (rawEntry.replayCompleted !== true) {
      throw new Error(
        "Disposition is missing replay payload or terminal marker",
      );
    }
    if (
      rawEntry.queuedInput !== undefined &&
      rawEntry.replayCompleted !== undefined
    ) {
      throw new Error("Disposition cannot be both replayable and completed");
    }
    if (rawEntry.preparedTerminal !== undefined) {
      const prepared = rawEntry.preparedTerminal;
      if (
        !isRecord(prepared) ||
        (prepared.preparedAt !== undefined &&
          (typeof prepared.preparedAt !== "number" ||
            !Number.isFinite(prepared.preparedAt))) ||
        (prepared.preparationSequence !== undefined &&
          (!Number.isSafeInteger(prepared.preparationSequence) ||
            (prepared.preparationSequence as number) < 0)) ||
        (prepared.inputDispositionKeys !== undefined &&
          (!Array.isArray(prepared.inputDispositionKeys) ||
            prepared.inputDispositionKeys.length >
              MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE ||
            !prepared.inputDispositionKeys.every(
              (key) => typeof key === "string",
            ))) ||
        (prepared.publicationClaimed !== undefined &&
          prepared.publicationClaimed !== true) ||
        (prepared.persistWithoutConsumers !== undefined &&
          prepared.persistWithoutConsumers !== true) ||
        (prepared.suppressConsumerPublication !== undefined &&
          prepared.suppressConsumerPublication !== true) ||
        !isRecord(prepared.scope) ||
        (prepared.scope.agentId !== null &&
          typeof prepared.scope.agentId !== "string") ||
        typeof prepared.scope.conversationId !== "string" ||
        getConversationRuntimeKey(
          prepared.scope.agentId,
          prepared.scope.conversationId,
        ) !== runtimeKey ||
        !isRecord(prepared.message) ||
        prepared.message.type !== "turn_finished" ||
        typeof prepared.message.turn_id !== "string" ||
        typeof prepared.message.stop_reason !== "string" ||
        (prepared.message.terminal_consumer_ids !== undefined &&
          (!Array.isArray(prepared.message.terminal_consumer_ids) ||
            !prepared.message.terminal_consumer_ids.every(
              (id) => typeof id === "string",
            ))) ||
        (prepared.message.run_id !== undefined &&
          typeof prepared.message.run_id !== "string") ||
        (prepared.message.error !== undefined &&
          typeof prepared.message.error !== "string") ||
        !isRecord(prepared.owner) ||
        (prepared.owner.connectionId !== null &&
          typeof prepared.owner.connectionId !== "string") ||
        typeof prepared.owner.canRotate !== "boolean" ||
        (prepared.owner.lineageId !== null &&
          typeof prepared.owner.lineageId !== "string") ||
        (prepared.owner.terminalIdentity !== undefined &&
          typeof prepared.owner.terminalIdentity !== "string") ||
        (prepared.owner.interruptedRevision !== undefined &&
          typeof prepared.owner.interruptedRevision !== "string") ||
        (prepared.owner.recoveryLineageId !== undefined &&
          typeof prepared.owner.recoveryLineageId !== "string") ||
        (prepared.owner.interruptedAuthorityRevision !== undefined &&
          typeof prepared.owner.interruptedAuthorityRevision !== "string") ||
        (prepared.owner.preparationSequence !== undefined &&
          (!Number.isSafeInteger(prepared.owner.preparationSequence) ||
            (prepared.owner.preparationSequence as number) < 0)) ||
        rawEntry.queuedInput !== undefined ||
        rawEntry.replayCompleted !== true
      ) {
        throw new Error("Prepared input terminal is invalid");
      }
    }
    if (!legacyAuthorityQuarantineEntryIsValid(rawEntry, runtimeKey)) {
      throw new Error("Legacy terminal quarantine is invalid");
    }
    if (
      rawEntry.completedTerminalRevision !== undefined &&
      typeof rawEntry.completedTerminalRevision !== "string"
    ) {
      throw new Error("Completed terminal revision is invalid");
    }
    const authority = rawEntry.completedTerminalAuthority;
    if (
      authority !== undefined &&
      (!isRecord(authority) ||
        typeof authority.interruptedRevision !== "string" ||
        typeof authority.authorityRevision !== "string" ||
        (authority.recoveryLineageId !== undefined &&
          typeof authority.recoveryLineageId !== "string") ||
        (authority.terminalIdentity !== undefined &&
          typeof authority.terminalIdentity !== "string") ||
        (authority.preparationSequence !== undefined &&
          (!Number.isSafeInteger(authority.preparationSequence) ||
            (authority.preparationSequence as number) < 0)) ||
        (authority.publicationClaimed !== undefined &&
          authority.publicationClaimed !== true))
    ) {
      throw new Error("Completed terminal authority is invalid");
    }
  }
  for (const [key, rawReservation] of Object.entries(value.reservations)) {
    const [runtimeKey] = parseDispositionKey(key);
    if (
      !isRecord(rawReservation) ||
      rawReservation.runtimeKey !== runtimeKey ||
      !Number.isSafeInteger(rawReservation.generation) ||
      typeof rawReservation.token !== "string" ||
      !Number.isSafeInteger(rawReservation.pid) ||
      (rawReservation.pid as number) <= 0 ||
      (rawReservation.processStart !== null &&
        typeof rawReservation.processStart !== "string")
    ) {
      throw new Error("Invalid accepted-input disposition reservation");
    }
  }
  value.version = 4;
  return value as DurableStore;
}
