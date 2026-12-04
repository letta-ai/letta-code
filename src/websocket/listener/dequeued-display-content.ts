import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import {
  scheduledTaskPromptDisplayText,
  stripNonScheduledSystemReminders,
} from "@/cron/scheduled-task-prompt";
import type { DequeuedBatch } from "@/queue/queue-runtime";
import { WIRE_LIMITS } from "./outbound-scheduler";

function isTextContentPart(
  part: unknown,
): part is { type: "text"; text: string } {
  return (
    !!part &&
    typeof part === "object" &&
    "type" in part &&
    (part as { type: unknown }).type === "text" &&
    "text" in part &&
    typeof (part as { text: unknown }).text === "string"
  );
}

function unwrapSystemReminderText(text: string): string | null {
  const trimmed = text.trim();
  if (
    trimmed.startsWith(SYSTEM_REMINDER_OPEN) &&
    trimmed.endsWith(SYSTEM_REMINDER_CLOSE)
  ) {
    return trimmed
      .slice(SYSTEM_REMINDER_OPEN.length, -SYSTEM_REMINDER_CLOSE.length)
      .trim();
  }
  return null;
}

function formatCronPromptForDisplay(text: string): string {
  const unwrapped = unwrapSystemReminderText(text) ?? text.trim();
  const lines = unwrapped.split(/\r?\n/);
  if (lines[1]?.startsWith("Description: ")) {
    lines.splice(1, 1);
  }
  return lines.join("\n").trim();
}

function getCronPromptDisplayForText(
  text: string,
  batch: DequeuedBatch,
): string | null {
  for (const item of batch.items) {
    if (item.kind !== "cron_prompt") {
      continue;
    }
    if (text === item.text || text.trim() === item.text.trim()) {
      return formatCronPromptForDisplay(item.text);
    }
  }
  return null;
}

function replaceCronPromptsForDisplay(
  text: string,
  batch: DequeuedBatch,
): string {
  let displayText = text;
  for (const item of batch.items) {
    if (item.kind !== "cron_prompt") {
      continue;
    }
    const display = formatCronPromptForDisplay(item.text);
    if (displayText.trim() === item.text.trim()) {
      displayText = display;
      continue;
    }
    displayText = displayText.split(item.text).join(display);
  }
  return displayText;
}

export function boundedDisplayContent(
  content: MessageCreate["content"],
  budget = WIRE_LIMITS.SCOPE_BYTES / 2,
): MessageCreate["content"] {
  if (
    (typeof content === "string" && content.length * 6 + 2 <= budget) ||
    (content.length <= budget &&
      Buffer.byteLength(JSON.stringify(content)) <= budget)
  )
    return content;
  const text =
    typeof content === "string"
      ? content
      : (content.find(isTextContentPart)?.text ?? "");
  const prefix = text
    .slice(0, Math.min(8192, Math.max(0, Math.floor((budget - 64) / 6))))
    .replace(/[\uD800-\uDBFF]$/u, "");
  const preview = `${prefix}… [display truncated]`;
  return typeof content === "string"
    ? preview
    : [{ type: "text", text: preview }];
}

export function dequeuedDisplayContent(
  rawContent: MessageCreate["content"],
  batch: DequeuedBatch,
): MessageCreate["content"] | undefined {
  let content: MessageCreate["content"];

  if (typeof rawContent === "string") {
    content = stripNonScheduledSystemReminders(
      replaceCronPromptsForDisplay(rawContent, batch),
    ).trim();
  } else if (Array.isArray(rawContent)) {
    content = rawContent.flatMap((part) => {
      if (!isTextContentPart(part)) return [part];
      const cronDisplay =
        getCronPromptDisplayForText(part.text, batch) ??
        scheduledTaskPromptDisplayText(part.text);
      const display =
        cronDisplay ?? stripNonScheduledSystemReminders(part.text);
      return display.trim() ? [{ ...part, text: display }] : [];
    }) as MessageCreate["content"];
  } else {
    return undefined;
  }

  const hasContent =
    typeof content === "string"
      ? content.length > 0
      : Array.isArray(content) && content.length > 0;
  return hasContent ? boundedDisplayContent(content) : undefined;
}
