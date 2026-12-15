import { getSubagentProjectionSource } from "@/agent/subagent-state";
import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";

const starting = new Map<string, number>();

export function reserveSubagentSlot(scope?: {
  agentId: string;
  conversationId: string;
}): string | (() => void) {
  const env = getRuntimeExecutionEnv(
    process.env,
    getRuntimeContext()?.executionSettings,
  );
  const limit = Number(env.LETTA_MAX_CONCURRENT_SUBAGENTS);
  if (!Number.isSafeInteger(limit) || limit <= 0) return () => {};

  const owner = scope
    ? { agent_id: scope.agentId, conversation_id: scope.conversationId }
    : null;
  const key = JSON.stringify(owner);
  const pending = starting.get(key) ?? 0;
  let active = pending;
  for (const agent of getSubagentProjectionSource(owner).agents.values()) {
    if (agent.status === "pending" || agent.status === "running") active++;
  }
  if (active >= limit) {
    return `Concurrent subagent limit reached (${active}/${limit} active). Wait for a running subagent to finish or stop one with TaskStop before launching another.`;
  }

  starting.set(key, pending + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = starting.get(key) ?? 0;
    if (count <= 1) starting.delete(key);
    else starting.set(key, count - 1);
  };
}
