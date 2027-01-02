import type { SubagentResult } from "@/agent/subagents";
import type { CodexAppServerClient } from "./codex-app-server-client";
import {
  asRecord,
  codexReasoningText,
  describeCodexToolItem,
  describeCodexToolResult,
  isCapacityError,
  readString,
  TOOL_ITEM_TYPES,
  turnFailureCode,
  turnFailureMessage,
  turnReport,
} from "./codex-app-server-payloads";
import type { JsonRpcMessage } from "./codex-app-server-requests";
import type { TurnMessage, TurnSteers } from "./codex-steer-receipt";
import type { CodexTurnLifecycle } from "./codex-turn-lifecycle";
import {
  assistantPhase,
  type ExternalTextListener,
  type ExternalToolCallListener,
  type ExternalWorkerListeners,
  emitProgress,
} from "./external-tool-call";

export interface TurnState {
  threadId: string;
  client: CodexAppServerClient;
  activeTurnId?: string;
  activeWaiter?: TurnWaiter;
  finishedTurns: Set<string>;
}
export interface TurnOutcome {
  queued?: Promise<TurnMessage[]>;
  interruptedWithCommands?: boolean;
  result: SubagentResult;
  capacityFailure: boolean;
  ranTool: boolean;
  steered: boolean;
}
interface TurnWaiter {
  steers: TurnSteers;
  activeCommands: Set<string>;
  completedItems: Set<string>;
  deltas: Map<string, Map<number, string>>;
  interrupted?: boolean;
  turnId: string;
  execution: CodexTurnLifecycle;
  resolve: (value: TurnOutcome) => void;
  startedAt: number;
  model?: string;
  latestAgentMessage?: string;
  onToolCall?: ExternalToolCallListener;
  seenToolCallIds: Set<string>;
  onText?: ExternalTextListener;
  onToolResult?: ExternalWorkerListeners["onToolResult"];
  onReasoning?: ExternalWorkerListeners["onReasoning"];
  reportedText: ReportedText;
  textFromEarlierAttempts: ReadonlySet<string>;
  ranTool: boolean;
  errors: Array<Record<string, unknown>>;
}

export interface ReportedText {
  itemIds: Set<string>;
  texts: Set<string>;
}

function recordToolItem(waiter: TurnWaiter, item: Record<string, unknown>) {
  if (typeof item.type === "string" && TOOL_ITEM_TYPES.has(item.type)) {
    waiter.ranTool = true;
  }
  if (!waiter.onToolCall) return;
  const call = describeCodexToolItem(item);
  if (!call || waiter.seenToolCallIds.has(call.id)) return;
  waiter.seenToolCallIds.add(call.id);
  try {
    waiter.onToolCall(call);
  } catch {}
}

function recordTextItem(waiter: TurnWaiter, item: Record<string, unknown>) {
  const id = readString(item, "id");
  const { reportedText } = waiter;
  if (
    !waiter.onText ||
    typeof item.text !== "string" ||
    !item.text.trim() ||
    (id
      ? reportedText.itemIds.has(id)
      : reportedText.texts.has(item.text.trim())) ||
    waiter.textFromEarlierAttempts.has(item.text.trim())
  )
    return;
  if (id) reportedText.itemIds.add(id);
  reportedText.texts.add(item.text.trim());
  emitProgress(waiter.onText, item.text, assistantPhase(item.phase));
}

function recordItem(
  session: TurnState,
  params: Record<string, unknown>,
  completed: boolean,
): boolean {
  const turnId = readString(params, "turnId");
  if (turnId !== session.activeTurnId || !session.activeWaiter) return false;
  const item = asRecord(params.item);
  if (!item) return true;
  const waiter = session.activeWaiter;
  const id = readString(item, "id");
  if (id && waiter.completedItems.has(id)) return true;
  if (completed && id) waiter.completedItems.add(id);
  if (item.type === "userMessage") waiter.steers.record(item);
  if (item.type === "commandExecution" && id) {
    if (completed && item.status !== "inProgress")
      waiter.activeCommands.delete(id);
    else waiter.activeCommands.add(id);
  }
  if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity")
    waiter.ranTool = true;
  const buffered = completed && id ? bufferedText(waiter, id) : "";
  if (completed && id) waiter.deltas.delete(id);
  if (
    TOOL_ITEM_TYPES.has(String(item.type)) ||
    item.type === "collabAgentToolCall" ||
    item.type === "subAgentActivity" ||
    codexReasoningText(item) ||
    (item.type === "agentMessage" && readString(item, "text")?.trim())
  )
    waiter.execution.modelOutput();
  if (completed) waiter.execution.recordJobStates(item);
  recordToolItem(waiter, item);
  if (completed && item.type === "agentMessage") {
    const text = readString(item, "text") || buffered;
    if (text) {
      waiter.latestAgentMessage = text;
      recordTextItem(waiter, { ...item, text });
    }
  }
  if (completed) {
    const result = describeCodexToolResult(item);
    if (result) emitProgress(session.activeWaiter.onToolResult, result);
    const reasoning =
      item.type === "reasoning" ? codexReasoningText(item) || buffered : "";
    if (reasoning) emitProgress(session.activeWaiter.onReasoning, reasoning);
  }
  return true;
}

function bufferedText(waiter: TurnWaiter, id: string) {
  const parts = waiter.deltas.get(id);
  return parts
    ? [...parts]
        .sort(([a], [b]) => a - b)
        .map(([, text]) => text)
        .join("\n\n")
    : "";
}

function settleTurn(
  session: TurnState,
  params: Record<string, unknown>,
): boolean {
  const turn = asRecord(params.turn);
  const turnId = readString(turn, "id");
  if (
    !turn ||
    !turnId ||
    turnId !== session.activeTurnId ||
    !session.activeWaiter
  ) {
    return false;
  }
  const waiter = session.activeWaiter;
  if (Array.isArray(turn.items)) {
    for (const item of turn.items) {
      recordItem(session, { turnId, item }, true);
    }
  }
  for (const [id, parts] of waiter.deltas) {
    recordItem(
      session,
      {
        turnId,
        item: { id, type: parts.has(-1) ? "agentMessage" : "reasoning" },
      },
      true,
    );
  }
  session.activeTurnId = undefined;
  session.activeWaiter = undefined;
  const status = readString(turn, "status");
  const completed = status === "completed";
  session.finishedTurns.add(turnId);
  if (session.finishedTurns.size > 128) {
    const oldest = session.finishedTurns.values().next().value;
    if (oldest) session.finishedTurns.delete(oldest);
  }
  const cancelled = status === "interrupted" || waiter.interrupted;
  const unconfirmed = cancelled && waiter.steers.unconfirmed;
  if (cancelled) waiter.steers.cancel(new Error("Codex turn cancelled"));
  const queued = waiter.steers.unconfirmed
    ? waiter.steers.reconcile(session.client, session.threadId, turn)
    : undefined;
  session.client.finishTurn(turnId);
  const report = turnReport(params) || waiter.latestAgentMessage || "";
  if (report.trim()) waiter.execution.modelOutput();
  const turnError = asRecord(turn?.error);
  const failure = turnFailureMessage(turnError, waiter.errors);
  waiter.resolve({
    queued,
    interruptedWithCommands: cancelled && waiter.activeCommands.size > 0,
    result: {
      agentId: `codex_${session.threadId}`,
      runtimeSessionId: session.threadId,
      model: waiter.model,
      report,
      success: completed && !cancelled,
      ...(unconfirmed
        ? { error: "Codex turn cancelled before steer delivery was confirmed" }
        : completed
          ? {}
          : {
              error: failure ?? `Codex turn ${status ?? "failed"}`,
              errorCode: turnFailureCode(turnError, waiter.errors),
            }),
      durationMs: Date.now() - waiter.startedAt,
    },
    capacityFailure:
      !completed &&
      !cancelled &&
      [turnError, ...waiter.errors].some(
        (error) => error !== undefined && isCapacityError(error),
      ),
    ranTool: waiter.ranTool,
    steered: waiter.steers.steered || waiter.steers.unconfirmed,
  });
  return true;
}

function recordError(
  session: TurnState,
  params: Record<string, unknown>,
): boolean {
  const turnId = readString(params, "turnId");
  if (!turnId || turnId !== session.activeTurnId || !session.activeWaiter)
    return false;
  const error = asRecord(params.error);
  if (params.willRetry === false)
    return settleTurn(session, {
      turn: { id: turnId, status: "failed", error },
    });
  if (error && params.willRetry !== true)
    session.activeWaiter.errors.push(error);
  return true;
}

export function handleNotification(
  session: TurnState,
  message: JsonRpcMessage,
): boolean {
  if (!message.params) return true;
  const params = message.params;
  const threadId = readString(params, "threadId");
  if (threadId && threadId !== session.threadId) return true;
  if (message.method === "thread/closed" && threadId === session.threadId) {
    session.client.dispose(new Error("Codex thread closed"));
    return true;
  }
  const turnId =
    readString(params, "turnId") ?? readString(asRecord(params.turn), "id");
  if (turnId && session.finishedTurns.has(turnId)) return true;
  if (
    message.method === "item/agentMessage/delta" ||
    message.method === "item/reasoning/summaryTextDelta" ||
    message.method === "item/reasoning/textDelta"
  ) {
    if (!turnId || turnId !== session.activeTurnId) return false;
    const waiter = session.activeWaiter;
    const delta = readString(params, "delta");
    if (!waiter || !delta) return true;
    if (delta.trim()) waiter.execution.modelOutput();
    const id = readString(params, "itemId");
    if (
      !id ||
      waiter.completedItems.has(id) ||
      message.method === "item/reasoning/textDelta"
    )
      return true;
    const index =
      message.method === "item/agentMessage/delta"
        ? -1
        : Number(params.summaryIndex ?? 0);
    const parts = waiter.deltas.get(id) ?? new Map<number, string>();
    parts.set(index, (parts.get(index) ?? "") + delta);
    waiter.deltas.set(id, parts);
    return true;
  }
  if (message.method === "thread/tokenUsage/updated") {
    if (!turnId) return true;
    if (turnId !== session.activeTurnId || !session.activeWaiter) return false;
    session.activeWaiter.execution.recordTokenUsage(params.tokenUsage);
    return true;
  }
  if (message.method === "item/started") {
    return recordItem(session, message.params, false);
  }
  if (message.method === "item/completed") {
    return recordItem(session, message.params, true);
  }
  if (message.method === "turn/completed") {
    return settleTurn(session, message.params);
  }
  if (message.method === "error") {
    return recordError(session, message.params);
  }
  return true;
}
