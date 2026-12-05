import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { debugWarn } from "@/utils/debug";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import {
  acquireDurableFileLock,
  fsyncDirectory,
} from "@/websocket/listener/durable-file-lock";
import { listInterruptedTurnMainSnapshot } from "@/websocket/listener/interrupted-turn-input-ownership";
import { isInterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-schema";
import { writeInterruptedTurnRecordFile } from "@/websocket/listener/interrupted-turn-storage";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import {
  createRecoveryLineageSidecarAccess,
  type RecoveryLineageSidecar,
} from "@/websocket/listener/recovery-lineage-sidecar";
import type {
  PersistedTurnFinishedRecord,
  TerminalRowReader,
  TerminalRowStore,
  TurnRowReader,
  TurnRowStore,
} from "./turn-rows";

export function interruptedTurnName(
  agent: string,
  conversation: string,
): string {
  return `${encodeURIComponent(agent)}_${encodeURIComponent(conversation)}.json`;
}

export function createLegacyTurnFiles(
  directory: string,
  dependencies: {
    fsyncDirectory?: (directory: string) => void;
    lockWaitMs?: number;
  } = {},
): TurnRowStore {
  const sync = dependencies.fsyncDirectory ?? fsyncDirectory;
  const sidecarFiles = createRecoveryLineageSidecarAccess({
    directory,
    syncDirectory: sync,
    lockWaitMs: dependencies.lockWaitMs,
  });
  const path = (agentId: string, conversationId: string): string =>
    join(directory, interruptedTurnName(agentId, conversationId));
  const readRecordOrThrow = (file: string): InterruptedTurnRecord | null => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!isInterruptedTurnRecord(value, file, path)) {
        throw new Error("Invalid interrupted-turn record");
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const readRecord = (file: string): InterruptedTurnRecord | null => {
    try {
      return readRecordOrThrow(file);
    } catch (error) {
      debugWarn(
        "recovery",
        "Ignoring unreadable interrupted-turn record",
        file,
        error,
      );
      return null;
    }
  };
  const persist = (
    destination: string,
    record: InterruptedTurnRecord,
  ): void => {
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      writeInterruptedTurnRecordFile(
        temporary,
        destination,
        directory,
        record,
        sync,
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  const reader = (agentId: string, conversationId: string): TurnRowReader => {
    const destination = path(agentId, conversationId);
    return {
      main: () => readRecord(destination),
      mainOrThrow: () => readRecordOrThrow(destination),
      mainExists: () => existsSync(destination),
      sidecar: sidecarFiles.read,
    };
  };
  return {
    prepare() {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    },
    reader,
    transact(agentId, conversationId, rule) {
      const destination = path(agentId, conversationId);
      const release = acquireDurableFileLock(destination, {
        waitMs: dependencies.lockWaitMs,
      });
      try {
        const writtenSidecars: RecoveryLineageSidecar[] = [];
        return rule({
          ...reader(agentId, conversationId),
          putMain: (record) => persist(destination, record),
          removeMain(options) {
            let evidence: string;
            try {
              evidence = readFileSync(destination, "utf8");
              unlinkSync(destination);
            } catch (error) {
              if (
                options?.tolerateMissing &&
                (error as NodeJS.ErrnoException).code === "ENOENT"
              ) {
                return;
              }
              throw error;
            }
            try {
              sync(directory);
            } catch (error) {
              try {
                writeFileSync(destination, evidence, {
                  mode: 0o600,
                  flush: true,
                });
                sync(directory);
              } catch {}
              for (const sidecar of writtenSidecars) {
                try {
                  sidecarFiles.remove(sidecar);
                } catch {}
              }
              throw error;
            }
          },
          putSidecar(sidecar) {
            sidecarFiles.write(sidecar);
            writtenSidecars.push(sidecar);
          },
          removeSidecar: sidecarFiles.remove,
        });
      } finally {
        release();
      }
    },
    mains: () => listInterruptedTurnMainSnapshot(directory, readRecord),
    sidecars: sidecarFiles.list,
  };
}

export function encodeTurnFinishedScope(
  agentId: string | null,
  conversationId: string,
): string {
  return Buffer.from(JSON.stringify([agentId, conversationId])).toString(
    "base64url",
  );
}

export function decodeTurnFinishedScope(
  encoded: string,
): [agentId: string | null, conversationId: string] | null {
  try {
    const value = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as unknown;
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      (value[0] !== null && typeof value[0] !== "string") ||
      typeof value[1] !== "string" ||
      encodeTurnFinishedScope(value[0], value[1]) !== encoded
    ) {
      return null;
    }
    return [value[0], value[1]];
  } catch {
    return null;
  }
}

export function validateLegacyTerminalRecord(
  value: unknown,
  agentId: string | null,
  conversationId: string,
): PersistedTurnFinishedRecord {
  const record = value as PersistedTurnFinishedRecord;
  if (
    !record ||
    record.agentId !== agentId ||
    record.conversationId !== conversationId ||
    !Array.isArray(record.terminals) ||
    !record.terminals.every(
      (terminal) =>
        typeof terminal.id === "string" &&
        Number.isFinite(terminal.createdAt) &&
        terminal.message?.type === "turn_finished" &&
        typeof terminal.message.turn_id === "string" &&
        Array.isArray(terminal.requiredConsumerIds) &&
        terminal.requiredConsumerIds.every((id) => typeof id === "string") &&
        Array.isArray(terminal.acknowledgedConsumerIds) &&
        terminal.acknowledgedConsumerIds.every(
          (id) => typeof id === "string",
        ) &&
        !!terminal.owner &&
        (terminal.owner.connectionId === null ||
          typeof terminal.owner.connectionId === "string") &&
        typeof terminal.owner.canRotate === "boolean" &&
        (terminal.owner.terminalIdentity === undefined ||
          typeof terminal.owner.terminalIdentity === "string") &&
        (terminal.owner.interruptedRevision === undefined ||
          typeof terminal.owner.interruptedRevision === "string") &&
        (terminal.owner.recoveryLineageId === undefined ||
          typeof terminal.owner.recoveryLineageId === "string") &&
        (terminal.owner.interruptedAuthorityRevision === undefined ||
          typeof terminal.owner.interruptedAuthorityRevision === "string") &&
        (terminal.owner.preparationSequence === undefined ||
          (Number.isSafeInteger(terminal.owner.preparationSequence) &&
            terminal.owner.preparationSequence >= 0)),
    )
  ) {
    throw new Error("Invalid turn-finished record");
  }
  return record;
}

export function createLegacyTerminalFiles(
  directory: string,
  options: { lockAttempts?: number } = {},
): TerminalRowStore {
  const path = (agentId: string | null, conversationId: string) =>
    join(directory, `${encodeTurnFinishedScope(agentId, conversationId)}.json`);
  const readRecord = (
    agentId: string | null,
    conversationId: string,
  ): PersistedTurnFinishedRecord | null => {
    try {
      const record = JSON.parse(
        readFileSync(path(agentId, conversationId), "utf8"),
      ) as PersistedTurnFinishedRecord;
      return validateLegacyTerminalRecord(record, agentId, conversationId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const write = (record: PersistedTurnFinishedRecord): void => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const destination = path(record.agentId, record.conversationId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(record), {
        mode: 0o600,
        flush: true,
      });
      renameSyncWithRetry(temporary, destination);
      fsyncDirectory(directory);
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  const removeRecordFile = (recordPath: string): void => {
    rmSync(recordPath, { force: true });
    fsyncDirectory(directory);
  };
  const reader = (
    agentId: string | null,
    conversationId: string,
  ): TerminalRowReader => ({
    get: () => readRecord(agentId, conversationId),
  });
  return {
    reader,
    transact(agentId, conversationId, rule) {
      const release = acquireDurableFileLock(path(agentId, conversationId), {
        waitMs: (options.lockAttempts ?? 500) * 10,
      });
      try {
        return rule({
          ...reader(agentId, conversationId),
          set: write,
          clear: () => removeRecordFile(path(agentId, conversationId)),
        });
      } finally {
        release();
      }
    },
  };
}
