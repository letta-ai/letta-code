import { createHash } from "node:crypto";
import type { ClaudeSession } from "./claude-stream-session-types";
import { emitProgress } from "./external-tool-call";

export function isToolUse(type: unknown) {
  return (
    type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use"
  );
}

export function reportText(
  session: ClaudeSession,
  message: { id?: unknown; stop_reason?: unknown },
  type: "thinking" | "text",
  text: unknown,
): void {
  if (typeof text !== "string" || !text.trim()) return;
  const messageId = message.id;
  if (typeof messageId === "string") {
    const key = `${messageId}\u0000${type}\u0000${createHash("sha256").update(text).digest("hex")}`;
    if (session.seenTextBlocks.has(key)) return;
    session.seenTextBlocks.add(key);
  }
  if (type === "thinking") emitProgress(session.onReasoning, text);
  else if (message.stop_reason === "end_turn")
    emitProgress(session.onText, text, "final_answer");
  else if (message.stop_reason === "tool_use")
    emitProgress(session.onText, text, "commentary");
  else emitProgress(session.onText, text);
}
