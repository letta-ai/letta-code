import { setTimeout as delay } from "node:timers/promises";
import { APIError } from "@letta-ai/letta-client";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import {
  type AgentRuntimeStatusEntry,
  getAgentRuntimeStatus,
} from "@/backend/api/agents";
import {
  type EnqueueReceipt,
  type ExactSuperRun,
  getEnqueueAgentId,
} from "@/backend/api/conversation-enqueue";
import { ApiRequestError } from "@/backend/api/request";
import type { EnqueuedReply } from "@/headless-enqueue-wait";

export interface SuperRunWaitDeps {
  exact: (
    agentId: string,
    superRunId: string,
    signal: AbortSignal,
  ) => Promise<ExactSuperRun>;
  run: (runId: string, signal: AbortSignal) => Promise<Run>;
  messages: (runId: string, signal: AbortSignal) => Promise<Message[]>;
  onProgress?: (runIds: string[], signal: AbortSignal) => Promise<void>;
  runtimeStatus?: (
    agentId: string,
    conversationId: string,
    signal: AbortSignal,
  ) => Promise<AgentRuntimeStatusEntry | null>;
  onIdle?: (runId: string, text: string, backgroundCount: number) => boolean;
  onWake?: () => void;
  onReply?: (runId: string, text: string | null) => void;
  progressMs?: number;
  pollMs?: number;
  runLinkGraceMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

class RemoteExecutionFailed extends Error {}

export class RemoteExecutionStopped extends Error {}

const DEFAULT_RUN_LINK_GRACE_MS = 60_000;

export async function readConversationRuntimeStatus(
  agentId: string,
  conversationId: string,
  signal: AbortSignal,
): Promise<AgentRuntimeStatusEntry | null> {
  const snapshot = await getAgentRuntimeStatus(
    agentId,
    [conversationId],
    signal,
  );
  return (
    snapshot.statuses.find(
      (entry) => entry.conversation_id === conversationId,
    ) ?? null
  );
}

function isTransientReadError(error: unknown): boolean {
  if (error instanceof ApiRequestError || error instanceof APIError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return (
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

async function retryRead<T>(
  read: () => Promise<T>,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  failureLabel: string,
): Promise<T> {
  let failures = 0;
  while (true) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (!isTransientReadError(error)) {
        throw new RemoteExecutionFailed(
          `${failureLabel}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await sleep(
        Math.min(30_000, 1_000 * 2 ** Math.min(failures++, 5)),
        signal,
      );
    }
  }
}

function throwIfSuperRunFailed(run: ExactSuperRun): void {
  if (run.errored_at) {
    const detail = run.error
      ? ` during ${run.error.code}: ${run.error.message}`
      : "";
    throw new RemoteExecutionFailed(
      `Remote Super Run ${run.id} failed${detail}`,
    );
  }
  if (run.status === "CAN" || run.cancelled_at) {
    throw new RemoteExecutionStopped(
      `Remote Super Run ${run.id} was cancelled.`,
    );
  }
}

export function assistantText(messages: Message[]): string | null {
  const assistant = messages
    .filter((message) => message.message_type === "assistant_message")
    .sort((left, right) => (right.seq_id ?? 0) - (left.seq_id ?? 0))[0];
  if (assistant?.message_type !== "assistant_message") return null;
  const text =
    typeof assistant.content === "string"
      ? assistant.content
      : assistant.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
  return text.trim() ? text : null;
}

function noReplyMessage(receipt: EnqueueReceipt): string {
  return `Remote task finished. Its reply was not collected. Read the conversation with: letta messages list --agent ${getEnqueueAgentId(receipt)} --conversation ${receipt.conversation_id}. Do not launch the task again to retrieve its result.`;
}

export async function waitForAcceptedSuperRun(
  receipt: EnqueueReceipt,
  signal: AbortSignal,
  deps: SuperRunWaitDeps,
): Promise<EnqueuedReply> {
  const pollMs = deps.pollMs ?? 1_000;
  const runLinkGraceMs = deps.runLinkGraceMs ?? DEFAULT_RUN_LINK_GRACE_MS;
  let completedWithoutRunSince: number | undefined;
  const progressMs = deps.progressMs ?? 3_000;
  let lastProgressAt: number | undefined;
  const reportProgress = async (runIds: string[], force: boolean) => {
    if (!deps.onProgress || runIds.length === 0) return;
    const now = Date.now();
    if (
      !force &&
      lastProgressAt !== undefined &&
      now - lastProgressAt < progressMs
    ) {
      return;
    }
    lastProgressAt = now;
    try {
      await deps.onProgress(
        runIds,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      );
    } catch {
      signal.throwIfAborted();
    }
  };
  const sleep =
    deps.sleep ??
    ((ms: number, waitSignal: AbortSignal) =>
      delay(ms, undefined, { signal: waitSignal }));

  let newestRunId: string | undefined;
  let idleNotified = false;
  const reportIdle = async (exact: ExactSuperRun) => {
    if (!deps.runtimeStatus || !deps.onIdle) return;
    const runId = exact.run_ids[0];
    if (!runId) return;
    try {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const status = await deps.runtimeStatus(
        getEnqueueAgentId(receipt),
        receipt.conversation_id,
        readSignal,
      );
      if (!status) return;
      if (status.active_run_ids.some((id) => exact.run_ids.includes(id)))
        return;
      const count =
        (status.active_bash_count ?? 0) +
        (status.active_non_persistent_monitor_count ?? 0);
      if (
        idleNotified ||
        status.loop_state?.status !== "WAITING_ON_INPUT" ||
        count <= 0
      )
        return;
      const run = await deps.run(runId, readSignal);
      if (run.status !== "completed" || run.stop_reason === "requires_approval")
        return;
      const text = assistantText(await deps.messages(runId, readSignal));
      idleNotified = deps.onIdle(runId, text ?? "", count);
    } catch {
      signal.throwIfAborted();
    }
  };

  while (true) {
    signal.throwIfAborted();
    const exact = await retryRead(
      () =>
        deps.exact(
          getEnqueueAgentId(receipt),
          receipt.super_run_id,
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        ),
      signal,
      sleep,
      `Cloud status read for accepted Super Run ${receipt.super_run_id} failed`,
    );
    if (exact.id !== receipt.super_run_id) {
      throw new RemoteExecutionFailed(
        `Exact Super Run read returned ${exact.id} for ${receipt.super_run_id}.`,
      );
    }
    const runId = exact.run_ids[0];
    if (runId && runId !== newestRunId) {
      if (newestRunId) deps.onWake?.();
      newestRunId = runId;
      idleNotified = false;
    }
    if (exact.errored_at || exact.status === "CAN" || exact.cancelled_at)
      await reportProgress(exact.run_ids, true);
    throwIfSuperRunFailed(exact);
    const terminal = exact.status === "COM" || exact.completed_at !== null;
    if (!terminal) {
      await reportProgress(exact.run_ids, false);
      await reportIdle(exact);
      await sleep(pollMs, signal);
      continue;
    }

    if (!runId) {
      completedWithoutRunSince ??= Date.now();
      if (Date.now() - completedWithoutRunSince < runLinkGraceMs) {
        await sleep(pollMs, signal);
        continue;
      }
      throw new RemoteExecutionFailed(
        `Remote Super Run ${exact.id} completed without a correlated child run.`,
      );
    }
    const run = await retryRead(
      () =>
        deps.run(runId, AbortSignal.any([signal, AbortSignal.timeout(30_000)])),
      signal,
      sleep,
      `Remote child run read for ${runId} failed`,
    );
    if (run.status === "failed" || run.status === "cancelled") {
      await reportProgress(exact.run_ids, true);
      const ErrorType =
        run.status === "cancelled"
          ? RemoteExecutionStopped
          : RemoteExecutionFailed;
      throw new ErrorType(
        `Remote child run ${runId} ${run.status}${run.stop_reason ? ` (${run.stop_reason})` : ""}.`,
      );
    }
    if (run.status !== "completed") {
      await sleep(pollMs, signal);
      continue;
    }

    await reportProgress(exact.run_ids, true);
    let messages: Message[] = [];
    try {
      messages = await deps.messages(
        runId,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      );
    } catch {
      signal.throwIfAborted();
    }
    const text = assistantText(messages);
    deps.onReply?.(runId, text);
    return {
      text: text ?? noReplyMessage(receipt),
      runIds: exact.run_ids,
      stopReason: run.stop_reason ?? null,
    };
  }
}
