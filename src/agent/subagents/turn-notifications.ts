import { getCurrentWorkingDirectory } from "@/runtime-context";
import type { ExternalTurnEnd } from "@/tools/impl/external-tool-call";
import { LIMITS, truncateByChars } from "@/tools/impl/truncation";
import { addToMessageQueue } from "@/utils/message-queue-bridge";
import {
  formatTaskNotification,
  type NotificationScope,
  taskNotificationMessage,
} from "@/utils/task-notifications";

export type SubagentTurnEnd = ExternalTurnEnd;

interface TurnNotificationTarget {
  taskId: string;
  description: string;
  scope?: NotificationScope;
  delivered: Set<string>;
}

const MAX_TARGETS = 500;
const targets = new Map<string, TurnNotificationTarget>();

export const FINAL_TURN_ALREADY_DELIVERED =
  "(This final turn was already delivered in an earlier notification for this task.)";
export const EARLIER_TURNS_DELIVERED =
  "(Earlier turns of this task were already delivered in earlier notifications.)";

export function registerSubagentTurnNotifications(
  subagentId: string,
  target: { taskId: string; description: string; scope?: NotificationScope },
): void {
  targets.delete(subagentId);
  targets.set(subagentId, { ...target, delivered: new Set() });
  if (targets.size > MAX_TARGETS) {
    const oldest = targets.keys().next().value;
    if (oldest !== undefined) targets.delete(oldest);
  }
}

export function forgetSubagentTurnNotifications(subagentId: string): void {
  targets.delete(subagentId);
}

export function hasSubagentTurnNotifications(subagentId: string): boolean {
  return targets.has(subagentId);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function formatSubagentTurnNotification(
  taskId: string,
  description: string,
  turn: SubagentTurnEnd,
): string {
  const jobs = turn.waitingOn ?? [];
  const waiting = jobs.length > 0;
  const deadline =
    waiting && turn.timeoutMs
      ? ` If they are still running after ${Math.round(turn.timeoutMs / 60_000)} minute(s), the task completes with this turn as its result.`
      : "";
  const result = waiting
    ? `${turn.text}\n\nWaiting on:\n${jobs.map((job) => `- ${job}`).join("\n")}\n\nThe agent resumes when they finish.${deadline}`
    : turn.text;
  return formatTaskNotification({
    taskId,
    status: waiting ? "waiting" : "running",
    summary: waiting
      ? `Agent "${description}" is waiting on ${plural(jobs.length, "background job")}`
      : `Agent "${description}" ended a turn and is still running`,
    result: truncateByChars(result, LIMITS.TASK_OUTPUT_CHARS, "Task", {
      workingDirectory: getCurrentWorkingDirectory(),
    }).content,
  });
}

export function notifySubagentTurnEnd(
  subagentId: string,
  turn: SubagentTurnEnd,
): boolean {
  const target = targets.get(subagentId);
  const text = turn.text.trim();
  if (!target || !text) return false;
  if (target.delivered.has(text) && !turn.waitingOn?.length) return true;
  target.delivered.add(text);
  addToMessageQueue({
    kind: "task_notification",
    ...taskNotificationMessage(
      formatSubagentTurnNotification(target.taskId, target.description, turn),
    ),
    agentId: target.scope?.agentId,
    conversationId: target.scope?.conversationId,
    actingUserId: target.scope?.actingUserId,
    clientMessageIds: target.scope?.clientMessageIds,
  });
  return true;
}

export function completionReport(subagentId: string, report: string): string {
  const delivered = targets.get(subagentId)?.delivered;
  if (!delivered || delivered.size === 0) return report;
  if (delivered.has(report.trim())) return FINAL_TURN_ALREADY_DELIVERED;
  return report.trim()
    ? `${report}\n\n${EARLIER_TURNS_DELIVERED}`
    : EARLIER_TURNS_DELIVERED;
}
