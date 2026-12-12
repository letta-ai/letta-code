import type {
  MessageContentItem,
  TranscriptToolCallRow,
} from "@letta-ai/letta-agent-sdk";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import {
  buildMessageContentFromDisplay,
  resolvePlaceholders,
} from "@/cli/helpers/paste-registry";
import type { PermissionMode } from "@/permissions/mode";
import { isRecord } from "@/utils/type-guards";

export function toolInput(
  row: TranscriptToolCallRow,
  approved: ReadonlyMap<string, Record<string, unknown>>,
): { input: Record<string, unknown>; complete: boolean } {
  const override = approved.get(row.toolCallId);
  if (override) return { input: override, complete: true };
  if (!row.argumentsComplete && row.rawArguments)
    try {
      const parsed: unknown = JSON.parse(row.rawArguments);
      if (isRecord(parsed)) return { input: parsed, complete: true };
    } catch {}
  return { input: row.toolInput, complete: row.argumentsComplete };
}

export function queueRows(state: Snapshot) {
  const part = (item: unknown) =>
    isRecord(item) && item.type === "text" ? String(item.text) : "[Attachment]";
  return state.queue
    .filter((item) => item.source === "user")
    .map(({ content, id }) => ({
      paused: state.pausedQueueIds?.includes(id) ?? false,
      text: Array.isArray(content)
        ? content.map(part).join(" ")
        : String(content ?? "[Message]"),
    }));
}

export function isStreaming(state: Snapshot): boolean {
  const stopping = ["Interrupted", "Interrupt requested"];
  return state.turnActive && !stopping.includes(state.activity ?? "");
}

export type SubmissionIntent =
  | { type: "none" | "resume_queue" | "exit" }
  | { type: "send"; text: string; content?: MessageContentItem[] };

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export function submissionIntent(
  raw: string,
  hasPausedQueue: boolean,
): SubmissionIntent {
  const text = resolvePlaceholders(raw).trimEnd();
  if (!text) return { type: hasPausedQueue ? "resume_queue" : "none" };
  if (/^\/exit(?:\s|$)/i.test(text)) return { type: "exit" };
  const parts = buildMessageContentFromDisplay(raw).map((part) => {
    if (part.type === "text") return part;
    if (!IMAGE_TYPES.includes(part.source.media_type))
      throw new Error("Unsupported image type");
    return part as MessageContentItem;
  });
  const images = parts.some((part) => part.type === "image");
  return { type: "send", text, content: images ? parts : undefined };
}

const MODE_CYCLE: PermissionMode[] = [
  "unrestricted",
  "acceptEdits",
  "standard",
];

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  const index = MODE_CYCLE.indexOf(mode);
  return MODE_CYCLE[(index + 1) % MODE_CYCLE.length] ?? "standard";
}

export function unsupportedCommand(
  text: string,
  raw: Record<string, unknown> | undefined,
): string | undefined {
  const id = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text)?.[1];
  if (!id || !raw || !Array.isArray(raw.supported_commands)) return undefined;
  const known = sessionCommands(raw).some(
    (command) => command.cmd === `/${id}`,
  );
  return known || raw.supported_commands.includes(id) ? undefined : id;
}
