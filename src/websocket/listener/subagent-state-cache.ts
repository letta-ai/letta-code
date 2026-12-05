import { isDeepStrictEqual } from "node:util";
import { getSubagentProjectionSource } from "@/agent/subagent-state";
import type { RuntimeScope, SubagentSnapshot } from "@/types/protocol_v2";

const projections = new WeakMap<
  object,
  { revision: number; value: SubagentSnapshot[] }
>();
const audiences = new WeakMap<object, Map<string, SubagentSnapshot[]>>();

function cachedSubagentProjection(
  owner: object,
  revision: number,
  build: () => SubagentSnapshot[],
): SubagentSnapshot[] {
  const prior = projections.get(owner);
  if (prior?.revision === revision) return prior.value;
  const next = build();
  const value =
    prior && isDeepStrictEqual(prior.value, next) ? prior.value : next;
  projections.set(owner, { revision, value });
  return value;
}

export function clearSubagentSnapshotCache(owner: object): void {
  audiences.delete(owner);
}

export function shouldEmitSubagentSnapshot(
  owner: object,
  scope: RuntimeScope<string | null> | null,
  snapshot: SubagentSnapshot[],
  options?: { onlyIfChanged?: boolean },
): boolean {
  const key = JSON.stringify(scope);
  let cache = audiences.get(owner);
  if (!cache) {
    cache = new Map();
    audiences.set(owner, cache);
  }
  const previous = cache.get(key);
  if (snapshot.length) cache.set(key, snapshot);
  else cache.delete(key);
  return (
    !options?.onlyIfChanged ||
    (snapshot.length ? previous !== snapshot : !!previous)
  );
}

export function projectSubagents(
  runtimeScope: RuntimeScope<string | null> | null,
): SubagentSnapshot[] {
  const { agents, revision } = getSubagentProjectionSource(runtimeScope);
  return cachedSubagentProjection(agents, revision, () =>
    Array.from(agents.values())
      .filter((a) => !a.silent || a.isBackground === true)
      .map((a) => ({
        subagent_id: a.id,
        subagent_type: a.type,
        ...(a.launchTool ? { launch_tool: a.launchTool } : {}),
        description: a.description,
        prompt: a.prompt,
        status: a.status,
        agent_url: a.agentURL,
        agent_id: a.agentId ?? null,
        conversation_id: a.conversationId ?? null,
        super_run_id: a.superRunId,
        model: a.model,
        is_background: a.isBackground,
        claims_parent_runtime: a.claimsParentRuntime,
        silent: a.silent,
        tool_call_id: a.toolCallId,
        parent_agent_id: a.parentAgentId,
        parent_conversation_id: a.parentConversationId,
        start_time: a.startTime,
        tool_calls: a.toolCalls,
        ...(a.progressTexts?.length ? { progress_texts: a.progressTexts } : {}),
        ...(a.eventSeq !== undefined ? { event_seq: a.eventSeq } : {}),
        total_tokens: a.totalTokens,
        duration_ms: a.durationMs,
        error: a.error,
        ...(a.result !== undefined ? { result: a.result } : {}),
      })),
  );
}
