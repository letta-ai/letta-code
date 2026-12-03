import type { ClaudeSession } from "./claude-stream-session-types";
import {
  emitProgress,
  formatExternalToolCallArgs,
  toolOutputText,
} from "./external-tool-call";

export function readRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

export function hasStreamModelOutput(event: Record<string, unknown>): boolean {
  const block =
    event.type === "content_block_start"
      ? readRecord(event.content_block)
      : event.type === "content_block_delta"
        ? readRecord(event.delta)
        : undefined;
  switch (block?.type) {
    case "text":
    case "text_delta":
      return typeof block.text === "string" && block.text.length > 0;
    case "thinking":
    case "thinking_delta":
      return typeof block.thinking === "string" && block.thinking.length > 0;
    case "tool_use":
      return typeof block.id === "string" && typeof block.name === "string";
    default:
      return false;
  }
}

function reportText(
  session: ClaudeSession,
  messageId: unknown,
  text: unknown,
): void {
  if (!session.onText || typeof text !== "string" || !text.trim()) return;
  const key = `${typeof messageId === "string" ? messageId : ""}\u0000${text.slice(0, 1_000)}`;
  if (session.seenTextBlocks.has(key)) return;
  session.seenTextBlocks.add(key);
  emitProgress(session.onText, text);
}

export function handleAssistant(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  const message = readRecord(value.message);
  const content = message?.content;
  if (!Array.isArray(content)) return;
  for (const entry of content) {
    const block = readRecord(entry);
    if (block?.type === "text") {
      reportText(session, message?.id, block.text);
      continue;
    }
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      if (block.thinking.trim())
        emitProgress(session.onReasoning, block.thinking);
      continue;
    }
    if (
      block?.type !== "tool_use" ||
      typeof block.id !== "string" ||
      typeof block.name !== "string" ||
      session.seenToolCallIds.has(block.id)
    )
      continue;
    session.seenToolCallIds.add(block.id);
    session.toolNames.set(block.id, block.name);
    emitProgress(session.onToolCall, {
      id: block.id,
      name: block.name,
      args: formatExternalToolCallArgs(block.input),
      input: block.input,
    });
  }
}

export function handleToolResults(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  const content = readRecord(value.message)?.content;
  if (!Array.isArray(content)) return;
  for (const entry of content) {
    const block = readRecord(entry);
    const id = block?.tool_use_id;
    if (block?.type !== "tool_result" || typeof id !== "string") continue;
    const name = session.toolNames.get(id);
    if (!session.toolNames.delete(id)) continue;
    emitProgress(session.onToolResult, {
      id,
      name,
      isError: block.is_error === true,
      output: toolOutputText(block.content),
    });
  }
}
