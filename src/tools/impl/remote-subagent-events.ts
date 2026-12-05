import { updateSubagent } from "@/agent/subagent-state";
import type { SubagentSnapshot } from "@/types/protocol_v2";
import type { ReadSubagentEventsResponse } from "@/types/subagent-protocol";
import {
  recordMissedRemoteEvents,
  recordRemoteTaskEvent,
  recordTaskProgressRemoteText,
  recordTaskProgressToolCall,
} from "./task-transcript";

type EventPage = Extract<ReadSubagentEventsResponse, { success: true }>;

export function followRemoteSubagentEvents(
  subagentId: string,
  read: (afterSeq: number) => Promise<EventPage>,
) {
  let cursor = 0;
  let requested = 0;
  let failures = 0;
  let draining = Promise.resolve();

  const pull = (target: number) => {
    requested = target;
    draining = draining.then(async () => {
      if (cursor >= requested) return;
      try {
        while (cursor < requested) {
          const page = await read(cursor);
          recordMissedRemoteEvents(subagentId, page.missed);
          for (const event of page.events)
            recordRemoteTaskEvent(subagentId, event);
          if (page.next_seq <= cursor) break;
          cursor = page.next_seq;
        }
        failures = 0;
      } catch {
        failures++;
        requested = cursor;
      }
    });
  };

  const recordSnapshot = (snapshot: SubagentSnapshot) => {
    if (typeof snapshot.event_seq === "number" && failures < 2) {
      if (snapshot.event_seq > requested) pull(snapshot.event_seq);
      return;
    }
    for (const call of snapshot.tool_calls ?? [])
      recordTaskProgressToolCall(subagentId, call);
    for (const entry of snapshot.progress_texts ?? []) {
      if (typeof entry?.id === "string" && typeof entry.text === "string")
        recordTaskProgressRemoteText(subagentId, {
          id: entry.id,
          at: typeof entry.at === "string" ? entry.at : "",
          text: entry.text,
        });
    }
  };

  return {
    recordSnapshot,
    async finish(final: SubagentSnapshot): Promise<void> {
      recordSnapshot(final);
      await draining;
      if (failures > 0 && cursor < (final.event_seq ?? 0)) {
        failures = 2;
        recordSnapshot(final);
      }
    },
  };
}

export async function followRemoteTask(
  follower: {
    readEvents(afterSeq: number): Promise<EventPage>;
    waitForTerminal(
      signal: AbortSignal | undefined,
      onProgress: (snapshot: SubagentSnapshot) => void,
    ): Promise<SubagentSnapshot>;
  },
  subagentId: string,
  signal?: AbortSignal,
): Promise<SubagentSnapshot> {
  const progress = followRemoteSubagentEvents(subagentId, (afterSeq) =>
    follower.readEvents(afterSeq),
  );
  const final = await follower.waitForTerminal(signal, (snapshot) => {
    updateSubagent(subagentId, {
      toolCalls: snapshot.tool_calls,
      totalTokens: snapshot.total_tokens,
    });
    progress.recordSnapshot(snapshot);
  });
  await progress.finish(final);
  return final;
}
