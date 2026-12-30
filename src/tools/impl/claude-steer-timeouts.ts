export const REMOTE_SUBAGENT_MESSAGE_TIMEOUT_MS = 120_000;

export const REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS =
  5 * REMOTE_SUBAGENT_MESSAGE_TIMEOUT_MS;

export const CLAUDE_TURN_START_TIMEOUT_ERROR =
  "Claude turn did not become interruptible";

export const CLAUDE_INTERRUPT_ACK_TIMEOUT_ERROR =
  "Claude interrupt acknowledgement timed out";
