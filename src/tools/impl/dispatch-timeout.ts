import {
  closeSync,
  createReadStream,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { getSubagents, interruptActiveSubagents } from "@/agent/subagent-state";
import { getBackend } from "@/backend";
import { type BackgroundTask, backgroundTasks } from "./process_manager";
import { stopConversationBackground } from "./stop-conversation-background";
import { taskEventsFileFor } from "./task-transcript";
import { LIMITS } from "./truncation";
import { cancelConversationWakes } from "./wake";

export class DispatchTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Dispatch timed out after ${timeoutMs / 1000} seconds`);
  }
}

export async function runWithDispatchTimeout<T>(
  timeoutMs: number,
  controller: AbortController,
  subagentId: string,
  run: (onSpawn: () => void) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: () => void = () => {};
  const expired = new Promise<never>((_, reject) => {
    start = () => {
      if (timer !== undefined || controller.signal.aborted) return;
      timer = setTimeout(() => {
        const error = new DispatchTimeout(timeoutMs);
        reject(error);
        controller.abort(error);
        stopDispatchChildren(subagentId, error.message);
      }, timeoutMs);
    };
  });
  try {
    return await Promise.race([
      expired,
      Promise.resolve().then(() => run(start)),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function bindLocalSubagentTimeout(
  task: Pick<
    BackgroundTask,
    "lifecycle" | "abortController" | "remote" | "subagentId"
  >,
  agentId?: string,
  conversationId?: string,
): void {
  task.lifecycle?.onTerminal((outcome) => {
    if (outcome.status !== "timed_out" || outcome.exited || task.remote) return;
    task.abortController?.abort(new Error("Subagent wait timed out"));
    stopDispatchChildren(task.subagentId, "Subagent wait timed out", {
      agentId,
      conversationId,
    });
  });
}

function stopDispatchChildren(
  subagentId: string,
  reason: string,
  fallbackScope?: { agentId?: string; conversationId?: string },
): void {
  const root = getSubagents().find((agent) => agent.id === subagentId);
  const agentId =
    root?.agentId ?? root?.parentAgentId ?? fallbackScope?.agentId;
  const conversationId = root?.conversationId ?? fallbackScope?.conversationId;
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
    stopping.push(cancelConversationWakes(scope));
    stopping.push(
      Promise.resolve().then(() => getBackend().cancelConversation(target)),
    );
  }
  await Promise.allSettled(stopping);
}

export async function readDispatchPartialOutput(path: string): Promise<string> {
  let lastText = "";
  try {
    const lines = createInterface({
      input: createReadStream(taskEventsFileFor(path), { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (
          event?.type === "text" &&
          typeof event.text === "string" &&
          event.text.trim()
        ) {
          lastText = event.text;
        }
      } catch {}
    }
  } catch {}
  return lastText || readProgressTail(path);
}

function readProgressTail(path: string): string {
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
