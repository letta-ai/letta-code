import { truncateToWidth } from "@earendil-works/pi-tui";
import type { MessageContentItem } from "@letta-ai/letta-agent-sdk";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { buildMessageContentFromDisplay } from "@/cli/helpers/paste-registry";
import type { PermissionMode } from "@/permissions/mode";
import { sanitizeLine } from "@/tui/sanitize";

export function queueLines(state: Snapshot, width: number) {
  const rows = state.queue.filter((q) => q.source === "user").slice(-2);
  return rows.map(({ id, content }) => {
    const label = state.pausedQueueIds?.includes(id) ? "Paused" : "Queued";
    return truncateToWidth(
      `${label} · ${typeof content === "string" ? sanitizeLine(content) : "[Attachment]"}`,
      width,
    );
  });
}
export function isStreaming(state: Snapshot): boolean {
  return (
    state.turnActive &&
    state.activity !== "Interrupted" &&
    state.activity !== "Interrupt requested"
  );
}

export function attachments(raw: string): MessageContentItem[] | undefined {
  const parts = buildMessageContentFromDisplay(raw);
  for (const p of parts)
    if (
      p.type === "image" &&
      !/^image\/(jpeg|png|gif|webp)$/.test(p.source.media_type)
    )
      throw new Error("Unsupported image type");
  return parts.some((p) => p.type === "image")
    ? (parts as MessageContentItem[])
    : undefined;
}

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "unrestricted") return "acceptEdits";
  return mode === "acceptEdits" ? "standard" : "unrestricted";
}

export function unsupportedCommand(
  text: string,
  raw: Record<string, unknown> | undefined,
): string | undefined {
  const match = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text);
  const id = match?.[1];
  if (!id || !raw || !Array.isArray(raw.supported_commands)) return undefined;
  if (
    sessionCommands(raw).some((c) => c.cmd === `/${id}`) ||
    raw.supported_commands.includes(id)
  )
    return;
  return id;
}
