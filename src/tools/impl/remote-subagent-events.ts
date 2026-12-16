import { updateSubagent } from "@/agent/subagent-state";
import type { SubagentSnapshot } from "@/types/protocol_v2";
import type { ReadSubagentEventsResponse } from "@/types/subagent-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  recordMissedRemoteEvents,
  recordRemoteTaskEvent,
  recordTaskProgressRemoteText,
  recordTaskProgressToolCall,
  stopTaskProgressNotifications,
} from "./task-transcript";

export function followRemoteSubagentEvents(
  subagentId: string,
  read: (afterSeq: number) => Promise<ReadSubagentEventsResponse>,
) {
  let cursor = 0;
  let requested = 0;
  let failures = 0;
  let generation = 0;
  let unsupported = false;
  let draining = Promise.resolve();

  const pull = (target: number) => {
    requested = target;
    const socket = generation;
    draining = draining.then(async () => {
      while (socket === generation && cursor < requested && !unsupported) {
        try {
          const page = await read(cursor);
          if (socket !== generation) return;
          if (!page.success) throw new Error(page.error);
          failures = 0;
          recordMissedRemoteEvents(subagentId, page.missed);
          for (const event of page.events)
            recordRemoteTaskEvent(subagentId, event);
          if (page.next_seq <= cursor) {
            requested = cursor;
            break;
          }
          cursor = page.next_seq;
        } catch (error) {
          if (socket !== generation) return;
          unsupported =
            /^(?:unknown|unsupported) command(?::\s*read_subagent_events)?[.!]?$/i.test(
              getErrorMessage(error).trim(),
            );
          if (unsupported || ++failures >= 2) {
            requested = cursor;
            break;
          }
        }
      }
    });
  };

  const recordFallback = (snapshot: SubagentSnapshot) => {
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

  const recordSnapshot = (snapshot: SubagentSnapshot) => {
    if (typeof snapshot.event_seq === "number" && !unsupported) {
      if (snapshot.event_seq > requested) pull(snapshot.event_seq);
    } else {
      recordFallback(snapshot);
    }
  };

  return {
    recordSnapshot,
    reconnect() {
      generation++;
      failures = 0;
      requested = cursor;
    },
    async finish(final: SubagentSnapshot): Promise<void> {
      stopTaskProgressNotifications(subagentId);
      recordSnapshot(final);
      await draining;
      if (cursor < (final.event_seq ?? 0)) recordFallback(final);
    },
  };
}

export async function followRemoteTask(
  follower: {
    readEvents(afterSeq: number): Promise<ReadSubagentEventsResponse>;
    close(): void;
    waitForTerminal(
      signal: AbortSignal | undefined,
      onProgress: (snapshot: SubagentSnapshot) => void,
      onReconnect: () => void,
    ): Promise<SubagentSnapshot>;
  },
  subagentId: string,
  signal?: AbortSignal,
): Promise<SubagentSnapshot> {
  signal?.throwIfAborted();
  const abort = () => follower.close();
  signal?.addEventListener("abort", abort, { once: true });
  const progress = followRemoteSubagentEvents(subagentId, (afterSeq) =>
    follower.readEvents(afterSeq),
  );
  try {
    const final = await follower.waitForTerminal(
      signal,
      (snapshot) => {
        updateSubagent(subagentId, {
          toolCalls: snapshot.tool_calls,
          totalTokens: snapshot.total_tokens,
        });
        progress.recordSnapshot(snapshot);
      },
      progress.reconnect,
    );
    signal?.throwIfAborted();
    await progress.finish(final);
    return final;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
