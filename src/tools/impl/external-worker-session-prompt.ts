import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";

export function externalWorkerSessionReminder(sessionId: string): string {
  return `${SYSTEM_REMINDER_OPEN}Session ID: ${sessionId}${SYSTEM_REMINDER_CLOSE}`;
}

export function withExternalWorkerSessionId(
  prompt: string,
  sessionId: string,
): string {
  return `${prompt}\n\n${externalWorkerSessionReminder(sessionId)}`;
}
