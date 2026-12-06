import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentSnapshot } from "@/types/protocol_v2";
import {
  followRemoteSubagentEvents,
  followRemoteTask,
} from "./remote-subagent-events";
import { closeTaskProgressLog, openTaskProgressLog } from "./task-transcript";

test("replays remote progress after a failed socket and a transient error after reconnect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "subagent-events-"));
  const output = join(dir, "task.log");
  const snapshot: SubagentSnapshot = {
    subagent_id: "subagent",
    subagent_type: "claude-code",
    description: "work",
    status: "running",
    agent_url: null,
    start_time: 0,
    tool_calls: [],
    total_tokens: 0,
    duration_ms: 0,
    event_seq: 1,
  };
  const failedSocket = Promise.withResolvers<void>();
  let reads = 0;
  openTaskProgressLog(snapshot.subagent_id, output, undefined, {
    redactions: {},
  });
  try {
    const follow = followRemoteSubagentEvents(
      snapshot.subagent_id,
      async () => {
        reads++;
        if (reads === 2) failedSocket.resolve();
        if (reads <= 3) throw new Error("temporary read failure");
        return {
          type: "read_subagent_events_response",
          request_id: "events",
          runtime: { agent_id: "agent", conversation_id: "conversation" },
          subagent_id: snapshot.subagent_id,
          success: true,
          events: [
            {
              seq: 1,
              at: "2026-01-01T00:00:00Z",
              type: "text",
              text: "recovered progress",
            },
          ],
          next_seq: 1,
          has_more: false,
          missed: 0,
        };
      },
    );
    follow.recordSnapshot(snapshot);
    await failedSocket.promise;
    follow.reconnect();
    await follow.finish({ ...snapshot, status: "completed" });
    expect(await readFile(output, "utf8")).toContain("recovered progress");
  } finally {
    closeTaskProgressLog(snapshot.subagent_id);
    await rm(dir, { recursive: true, force: true });
  }
});

test("returns the terminal result when an abort races terminal progress recording", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terminal-subagent-events-"));
  const output = join(dir, "task.log");
  const controller = new AbortController();
  const final: SubagentSnapshot = {
    subagent_id: "terminal-subagent",
    subagent_type: "claude-code",
    description: "work",
    status: "completed",
    agent_url: null,
    start_time: 0,
    tool_calls: [],
    total_tokens: 0,
    duration_ms: 0,
    result: "done",
    event_seq: 1,
  };
  openTaskProgressLog(final.subagent_id, output, undefined, { redactions: {} });
  try {
    const result = await followRemoteTask(
      {
        waitForTerminal: async () => final,
        close: () => {},
        readEvents: async () => {
          controller.abort();
          return {
            type: "read_subagent_events_response",
            request_id: "events",
            runtime: { agent_id: "agent", conversation_id: "conversation" },
            subagent_id: final.subagent_id,
            success: true,
            events: [
              {
                seq: 1,
                at: "2026-01-01T00:00:00Z",
                type: "text",
                text: "terminal progress",
              },
            ],
            next_seq: 1,
            has_more: false,
            missed: 0,
          };
        },
      },
      final.subagent_id,
      controller.signal,
    );
    expect(result).toBe(final);
    expect(await readFile(output, "utf8")).toContain("terminal progress");
  } finally {
    closeTaskProgressLog(final.subagent_id);
    await rm(dir, { recursive: true, force: true });
  }
});
