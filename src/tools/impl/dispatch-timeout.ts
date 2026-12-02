import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { getSubagents, interruptActiveSubagents } from "@/agent/subagent-state";
import { getBackend } from "@/backend";
import { backgroundTasks } from "./process_manager";
import { stopConversationBackground } from "./stop-conversation-background";
import { LIMITS } from "./truncation";

export class DispatchTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Dispatch timed out after ${timeoutMs / 1000} seconds`);
  }
}

export async function runWithDispatchTimeout<T>(
  timeoutMs: number,
  controller: AbortController,
  subagentId: string,
  run: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new DispatchTimeout(timeoutMs);
      reject(error);
      controller.abort(error);
      stopDispatchChildren(subagentId, error.message);
    }, timeoutMs);
  });
  try {
    return await Promise.race([expired, Promise.resolve().then(run)]);
  } finally {
    clearTimeout(timer);
  }
}

function stopDispatchChildren(subagentId: string, reason: string): void {
  const root = getSubagents().find((agent) => agent.id === subagentId);
  const agentId = root?.agentId ?? root?.parentAgentId;
  const conversationId = root?.conversationId;
  if (agentId && conversationId) {
    void stopDispatchScope({ agentId, conversationId }, reason);
  }
}

export async function stopDispatchScope(
  root: { agentId: string; conversationId: string },
  reason: string,
): Promise<void> {
  const agents = getSubagents();
  const scopes = [root];
  const seen = new Set<string>();
  const stopping: Promise<unknown>[] = [];
  for (const scope of scopes) {
    const { agentId, conversationId } = scope;
    const target = conversationId === "default" ? agentId : conversationId;
    if (seen.has(target)) continue;
    seen.add(target);
    for (const child of agents) {
      if (
        child.parentAgentId !== agentId ||
        child.parentConversationId !== conversationId ||
        (child.status !== "pending" && child.status !== "running")
      )
        continue;
      if (child.agentId && child.conversationId) {
        scopes.push({
          agentId: child.agentId,
          conversationId: child.conversationId,
        });
      }
      const task = [...backgroundTasks.values()].find(
        (task) => task.subagentId === child.id,
      );
      if (task && !task.remote && !task.stop)
        task.abortController?.abort(new Error(reason));
      if (task?.completion) stopping.push(task.completion);
    }
    interruptActiveSubagents(reason, { ...scope, exactConversation: true });
    stopping.push(stopConversationBackground(scope));
    stopping.push(
      Promise.resolve().then(() => getBackend().cancelConversation(target)),
    );
  }
  await Promise.allSettled(stopping);
}

export function readDispatchPartialOutput(path: string): string {
  try {
    const fd = openSync(path, "r");
    try {
      const { size } = fstatSync(fd);
      const tail = Buffer.alloc(Math.min(size, LIMITS.TASK_OUTPUT_CHARS));
      const bytes = readSync(fd, tail, 0, tail.length, size - tail.length);
      return tail.toString("utf8", 0, bytes).trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}
