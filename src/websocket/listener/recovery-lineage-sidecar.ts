import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ApprovalResult } from "@/agent/approval-execution";
import { isTerminalConsumerId } from "@/types/turn-finished-protocol";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import { acquireDurableFileLock } from "./durable-file-lock";
import { isInputIdentity, isTeleportIntent } from "./interrupted-turn-schema";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";
import type { InputIdentity } from "./types";

export interface RecoveryLineageSidecar {
  revision: string;
  agentId: string;
  conversationId: string;
  lineageId: string;
  sourceMainRevision: string;
  pendingSend?: InterruptedTurnRecord["pendingSend"];
  mcpOriginatorIds?: string[];
  state: "running" | "pending" | "retired";
  runId: string | null;
  toolCallIds: string[];
  unstartedToolCallIds?: string[];
  results: ApprovalResult[];
  exactResults?: ApprovalResult[];
  requestOtid: string;
  workingDirectory: string;
  actingUserId?: string;
  durableInputIdentities?: InputIdentity[];
  terminalConsumerIds?: string[];
  routingContexts?: InterruptedTurnRecord["routingContexts"];
  teleport?: InterruptedTurnRecord["teleport"];
  pendingAuthorityRevision?: string;
  retiredInterruptedRevision?: string;
  retiredAuthorityRevision?: string;
  retiredAt?: number;
}

const sidecarWriterInstanceId = randomUUID();

export const __recoveryLineageSidecarTestUtils = {
  sidecarWriterInstanceId,
};

export function recoverySidecarName(
  agentId: string,
  conversationId: string,
  lineageId: string,
): string {
  return `${encodeURIComponent(agentId)}_${encodeURIComponent(conversationId)}.json.recovery-${createHash(
    "sha256",
  )
    .update(lineageId)
    .digest("hex")
    .slice(0, 24)}`;
}

export function isRecoverySidecar(
  value: unknown,
): value is RecoveryLineageSidecar {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RecoveryLineageSidecar>;
  return (
    typeof candidate.revision === "string" &&
    typeof candidate.lineageId === "string" &&
    typeof candidate.sourceMainRevision === "string" &&
    (candidate.state === "running" ||
      candidate.state === "pending" ||
      candidate.state === "retired") &&
    typeof candidate.agentId === "string" &&
    typeof candidate.conversationId === "string" &&
    (candidate.runId === null || typeof candidate.runId === "string") &&
    Array.isArray(candidate.toolCallIds) &&
    candidate.toolCallIds.every((id) => typeof id === "string") &&
    Array.isArray(candidate.results) &&
    candidate.results.every(
      (result) => result && typeof result.tool_call_id === "string",
    ) &&
    (candidate.exactResults === undefined ||
      (Array.isArray(candidate.exactResults) &&
        candidate.exactResults.every(
          (result) => result && typeof result.tool_call_id === "string",
        ))) &&
    (candidate.unstartedToolCallIds === undefined ||
      (Array.isArray(candidate.unstartedToolCallIds) &&
        candidate.unstartedToolCallIds.every(
          (id) => typeof id === "string",
        ))) &&
    (candidate.actingUserId === undefined ||
      typeof candidate.actingUserId === "string") &&
    (candidate.durableInputIdentities === undefined ||
      (Array.isArray(candidate.durableInputIdentities) &&
        candidate.durableInputIdentities.every(isInputIdentity))) &&
    (candidate.terminalConsumerIds === undefined ||
      (Array.isArray(candidate.terminalConsumerIds) &&
        candidate.terminalConsumerIds.every(isTerminalConsumerId))) &&
    (candidate.teleport === undefined ||
      isTeleportIntent(candidate.teleport)) &&
    (candidate.pendingAuthorityRevision === undefined ||
      typeof candidate.pendingAuthorityRevision === "string") &&
    (candidate.state !== "retired" ||
      (candidate.retiredInterruptedRevision === undefined &&
        candidate.retiredAuthorityRevision === undefined &&
        candidate.retiredAt === undefined) ||
      (typeof candidate.retiredInterruptedRevision === "string" &&
        typeof candidate.retiredAuthorityRevision === "string" &&
        typeof candidate.retiredAt === "number")) &&
    typeof candidate.requestOtid === "string" &&
    typeof candidate.workingDirectory === "string"
  );
}

export function createRecoveryLineageSidecarAccess(params: {
  directory: string;
  syncDirectory: (directory: string) => void;
  lockWaitMs?: number;
}) {
  const canonicalSidecarName = /\.json\.recovery-[0-9a-f]{24}$/;
  const temporarySidecarName =
    /^(.+\.json)\.recovery-[0-9a-f]{24}\.(\d+)\.([0-9a-f-]{36})\.[0-9a-f-]{36}\.tmp$/;
  const legacyTemporarySidecarName =
    /^(.+\.json)\.recovery-[0-9a-f]{24}\.(\d+)\.[0-9a-f-]{36}\.tmp$/;
  const staleTemporaryAgeMs = 60_000;
  const maximumTemporaryAgeMs = 24 * 60 * 60 * 1_000;
  const path = (agent: string, conversation: string, id: string) =>
    join(params.directory, recoverySidecarName(agent, conversation, id));

  const read = (
    agentId: string,
    conversationId: string,
    lineageId: string,
  ): RecoveryLineageSidecar | null => {
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(path(agentId, conversationId, lineageId), "utf8"),
      );
      if (
        !isRecoverySidecar(parsed) ||
        parsed.agentId !== agentId ||
        parsed.conversationId !== conversationId ||
        parsed.lineageId !== lineageId
      ) {
        throw new Error("Invalid recovery-lineage sidecar");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };

  const write = (sidecar: RecoveryLineageSidecar): void => {
    mkdirSync(params.directory, { recursive: true, mode: 0o700 });
    const destination = path(
      sidecar.agentId,
      sidecar.conversationId,
      sidecar.lineageId,
    );
    const temporary = `${destination}.${process.pid}.${sidecarWriterInstanceId}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(sidecar), {
        mode: 0o600,
        flush: true,
      });
      renameSyncWithRetry(temporary, destination);
      params.syncDirectory(params.directory);
    } finally {
      rmSync(temporary, { force: true });
    }
  };

  const remove = (sidecar: RecoveryLineageSidecar): void => {
    rmSync(path(sidecar.agentId, sidecar.conversationId, sidecar.lineageId), {
      force: true,
    });
    params.syncDirectory(params.directory);
  };

  const list = (): RecoveryLineageSidecar[] => {
    const removeMalformedOrphan = (file: string) => {
      const separator = file.indexOf(".recovery-");
      const mainFile = separator >= 0 ? file.slice(0, separator) : "";
      if (!mainFile || existsSync(join(params.directory, mainFile))) return;
      try {
        rmSync(join(params.directory, file), { force: true });
        params.syncDirectory(params.directory);
      } catch {}
    };
    try {
      const files = readdirSync(params.directory);
      for (const file of files) {
        const temporaryMatch =
          file.match(temporarySidecarName) ??
          file.match(legacyTemporarySidecarName);
        if (!temporaryMatch) continue;
        try {
          const mainFile = temporaryMatch[1];
          if (!mainFile) continue;
          const ownerPid = Number(temporaryMatch[2]);
          const ownerInstanceId = temporaryMatch[3];
          const ownerIsCurrentWriter =
            ownerPid === process.pid &&
            ownerInstanceId === sidecarWriterInstanceId;
          let ownerIsAlive = true;
          if (
            ownerPid === process.pid &&
            ownerInstanceId !== sidecarWriterInstanceId
          ) {
            ownerIsAlive = false;
          } else {
            try {
              process.kill(ownerPid, 0);
            } catch (error) {
              ownerIsAlive = (error as NodeJS.ErrnoException).code !== "ESRCH";
            }
          }
          const ageMs =
            Date.now() - statSync(join(params.directory, file)).mtimeMs;
          if (
            !ownerIsCurrentWriter &&
            ((!ownerIsAlive && ageMs >= staleTemporaryAgeMs) ||
              ageMs >= maximumTemporaryAgeMs)
          ) {
            const release = acquireDurableFileLock(
              join(params.directory, mainFile),
              { waitMs: params.lockWaitMs },
            );
            try {
              const currentAgeMs =
                Date.now() - statSync(join(params.directory, file)).mtimeMs;
              if (
                !ownerIsCurrentWriter &&
                ((!ownerIsAlive && currentAgeMs >= staleTemporaryAgeMs) ||
                  currentAgeMs >= maximumTemporaryAgeMs)
              ) {
                rmSync(join(params.directory, file), { force: true });
                params.syncDirectory(params.directory);
              }
            } finally {
              release();
            }
          }
        } catch {}
      }
      return files
        .filter((file) => canonicalSidecarName.test(file))
        .flatMap((file) => {
          try {
            const value: unknown = JSON.parse(
              readFileSync(join(params.directory, file), "utf8"),
            );
            if (
              isRecoverySidecar(value) &&
              join(params.directory, file) ===
                path(value.agentId, value.conversationId, value.lineageId)
            ) {
              return [value];
            }
            removeMalformedOrphan(file);
            return [];
          } catch {
            removeMalformedOrphan(file);
            return [];
          }
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };

  return { list, read, remove, write };
}
