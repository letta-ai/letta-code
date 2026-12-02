import {
  sanitizeChannelProgressCore,
  truncateChannelProgressText,
} from "@/channels/progress-formatting";
import type { ChannelTurnProgressEvent } from "@/channels/types";
import { isNonEmptyString } from "./public-utils";

export const SLACK_ASSISTANT_STARTUP_STATUS = "is thinking...";
export const SLACK_ASSISTANT_WORKING_STATUS = "is working...";

const SLACK_LOADING_MESSAGE_MAX = 50;

export function sanitizeSlackStatusText(
  text: string,
  maxLength: number,
): string {
  const normalized = sanitizeChannelProgressCore(text)
    .replace(/[<>]/g, "")
    .replace(/&/g, "and")
    .replace(/\s+/g, " ")
    .trim();
  return truncateChannelProgressText(normalized, maxLength, "...");
}

export function formatSlackToolNameForDisplay(toolName: string): string {
  if (
    toolName === "Dispatch" ||
    toolName === "dispatch" ||
    toolName === "Task" ||
    toolName === "task" ||
    toolName === "Agent"
  ) {
    return "Subagent";
  }
  if (
    toolName === "Bash" ||
    toolName === "bash" ||
    toolName === "exec_command"
  ) {
    return "Bash";
  }
  return toolName;
}

export function resolveSlackConcreteActivity(
  event: ChannelTurnProgressEvent,
): string | null {
  if (event.kind === "command" && isNonEmptyString(event.command)) {
    return sanitizeSlackStatusText(
      formatSlackToolNameForDisplay(event.command),
      SLACK_LOADING_MESSAGE_MAX,
    );
  }
  if (
    event.kind !== "tool" ||
    !isNonEmptyString(event.toolName) ||
    event.toolName.toLowerCase() === "messagechannel"
  ) {
    return null;
  }

  const descriptions =
    event.toolBatchTitle !== undefined
      ? [event.toolBatchTitle]
      : [event.toolTitle, event.toolDetails];
  for (const description of descriptions) {
    if (!isNonEmptyString(description)) {
      continue;
    }
    const sanitized = sanitizeSlackStatusText(
      description,
      SLACK_LOADING_MESSAGE_MAX,
    );
    if (sanitized) {
      return sanitized;
    }
  }
  return null;
}
