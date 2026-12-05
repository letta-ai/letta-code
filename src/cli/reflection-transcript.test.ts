import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTranscriptDeltaJsonl,
  buildAutoReflectionPayload,
  buildMultiReflectionPayload,
  finalizeAutoReflectionPayload,
  finalizeMultiReflectionPayload,
  getReflectionTranscriptState,
  REFLECTION_STATE_SCHEMA_VERSION,
  readReflectionAutoSelection,
} from "@/cli/helpers/reflection-transcript";
import { getReflectionTranscriptPaths } from "@/cli/helpers/reflection-transcript-paths";
import { DIRECTORY_LIMIT_ENV } from "@/utils/directory-limits";

const DIRECTORY_LIMIT_ENV_KEYS = Object.values(DIRECTORY_LIMIT_ENV);
const ORIGINAL_DIRECTORY_ENV = Object.fromEntries(
  DIRECTORY_LIMIT_ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<string, string | undefined>;

function restoreDirectoryLimitEnv(): void {
  for (const key of DIRECTORY_LIMIT_ENV_KEYS) {
    const original = ORIGINAL_DIRECTORY_ENV[key];
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
}

describe("reflectionTranscript helper", () => {
  const agentId = "agent-test";
  const conversationId = "conv-test";
  let testRoot: string;

  beforeEach(async () => {
    testRoot = await mkdtemp(join(tmpdir(), "letta-transcript-test-"));
    process.env.LETTA_TRANSCRIPT_ROOT = testRoot;
  });

  afterEach(async () => {
    restoreDirectoryLimitEnv();
    delete process.env.LETTA_TRANSCRIPT_ROOT;
    await rm(testRoot, { recursive: true, force: true });
  });

  test("v2 message-id state migrates from turn counts to assistant step counts", async () => {
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "first", messageId: "u1" },
      {
        kind: "assistant",
        id: "a1",
        text: "first done",
        phase: "finished",
        messageId: "a1",
      },
      { kind: "user", id: "u2", text: "second", messageId: "u2" },
      {
        kind: "assistant",
        id: "a2",
        text: "second done",
        phase: "finished",
        messageId: "a2",
      },
    ]);

    const paths = getReflectionTranscriptPaths(agentId, conversationId);
    await writeFile(
      paths.statePath,
      `${JSON.stringify({
        schema_version: "v2_message_id",
        reflected_through_message_id: "a1",
        total_completed_turns: 2,
        reflected_completed_turns: 1,
        turns_since_last_successful_reflection: 1,
      })}\n`,
      "utf-8",
    );

    const state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.schema_version).toBe(REFLECTION_STATE_SCHEMA_VERSION);
    expect(state.reflected_through_message_id).toBe("a1");
    expect(state.total_completed_steps).toBe(2);
    expect(state.reflected_completed_steps).toBe(1);
    expect(state.steps_since_last_successful_reflection).toBe(1);
  });

  test("message-id cursor controls whether new payloads are available", async () => {
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "first", messageId: "u1" },
      {
        kind: "assistant",
        id: "a1",
        text: "done",
        phase: "finished",
        messageId: "a1",
      },
    ]);

    const payload = await buildAutoReflectionPayload(agentId, conversationId);
    expect(payload).not.toBeNull();
    if (!payload) return;
    await finalizeAutoReflectionPayload(
      agentId,
      conversationId,
      payload.payloadPath,
      payload.endSnapshotLine,
      true,
    );

    let state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.reflected_through_message_id).toBe("a1");
    expect(state.steps_since_last_successful_reflection).toBe(0);
    await expect(
      buildAutoReflectionPayload(agentId, conversationId),
    ).resolves.toBeNull();

    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u2", text: "second", messageId: "u2" },
    ]);

    state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.steps_since_last_successful_reflection).toBe(0);
    const secondPayload = await buildAutoReflectionPayload(
      agentId,
      conversationId,
    );
    expect(secondPayload).not.toBeNull();
    expect(secondPayload?.startMessageId).toBe("u2");
    expect(secondPayload?.endMessageId).toBe("u2");
  });

  test("assistant steps appended during reflection are preserved across finalize", async () => {
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "first", messageId: "u1" },
      {
        kind: "assistant",
        id: "a1",
        text: "ok",
        phase: "finished",
        messageId: "a1",
      },
    ]);

    const payload = await buildAutoReflectionPayload(agentId, conversationId);
    expect(payload).not.toBeNull();
    if (!payload) return;

    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u2", text: "second", messageId: "u2" },
      {
        kind: "assistant",
        id: "a2",
        text: "second done",
        phase: "finished",
        messageId: "a2",
      },
    ]);
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u3", text: "third", messageId: "u3" },
      {
        kind: "assistant",
        id: "a3",
        text: "third done",
        phase: "finished",
        messageId: "a3",
      },
    ]);

    await finalizeAutoReflectionPayload(
      agentId,
      conversationId,
      payload.payloadPath,
      payload.endSnapshotLine,
      true,
    );

    const state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.total_completed_steps).toBe(3);
    expect(state.reflected_completed_steps).toBe(1);
    expect(state.steps_since_last_successful_reflection).toBe(2);
    expect(state.reflected_through_message_id).toBe("a1");
  });

  test("assistant-only delta advances completed-step counter", async () => {
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "hello", messageId: "u1" },
    ]);

    let state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.total_completed_steps).toBe(0);

    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      {
        kind: "assistant",
        id: "a1",
        text: "hi",
        phase: "finished",
        messageId: "a1",
      },
    ]);

    state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.total_completed_steps).toBe(1);
  });

  test("concurrent append and finalize do not lose state updates", async () => {
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "hello", messageId: "u1" },
      {
        kind: "assistant",
        id: "a1",
        text: "hi",
        phase: "finished",
        messageId: "a1",
      },
    ]);

    const payload = await buildAutoReflectionPayload(agentId, conversationId);
    expect(payload).not.toBeNull();
    if (!payload) return;

    await Promise.all([
      appendTranscriptDeltaJsonl(agentId, conversationId, [
        { kind: "user", id: "u2", text: "second", messageId: "u2" },
        {
          kind: "assistant",
          id: "a2",
          text: "second done",
          phase: "finished",
          messageId: "a2",
        },
      ]),
      finalizeAutoReflectionPayload(
        agentId,
        conversationId,
        payload.payloadPath,
        payload.endSnapshotLine,
        true,
      ),
      appendTranscriptDeltaJsonl(agentId, conversationId, [
        { kind: "user", id: "u3", text: "third", messageId: "u3" },
        {
          kind: "assistant",
          id: "a3",
          text: "third done",
          phase: "finished",
          messageId: "a3",
        },
      ]),
    ]);

    const state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.total_completed_steps).toBe(3);
    expect(state.reflected_completed_steps).toBe(1);
    expect(state.steps_since_last_successful_reflection).toBe(2);
    expect(state.reflected_through_message_id).toBe("a1");
  });

  test("concurrent appends to the same conversation serialize via the state lock", async () => {
    const appends = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        appendTranscriptDeltaJsonl(agentId, conversationId, [
          {
            kind: "assistant",
            id: `a${i}`,
            text: `msg ${i}`,
            phase: "finished",
            messageId: `a${i}`,
          },
        ]),
      ),
    );

    expect(appends).toEqual([1, 1, 1, 1, 1]);

    const state = await getReflectionTranscriptState(agentId, conversationId);
    expect(state.total_completed_steps).toBe(5);
  });

  test("multi finalizer advances only unreflected slices", async () => {
    const replayConv = "conv-replay";
    const freshConv = "conv-fresh";
    await appendTranscriptDeltaJsonl(agentId, replayConv, [
      { kind: "user", id: "u-r", text: "old", messageId: "u-r" },
      {
        kind: "assistant",
        id: "a-r",
        text: "old response",
        phase: "finished",
        messageId: "a-r",
      },
    ]);
    await appendTranscriptDeltaJsonl(agentId, freshConv, [
      { kind: "user", id: "u-f", text: "new", messageId: "u-f" },
      {
        kind: "assistant",
        id: "a-f",
        text: "new response",
        phase: "finished",
        messageId: "a-f",
      },
    ]);

    const replayPayload = await buildAutoReflectionPayload(agentId, replayConv);
    expect(replayPayload).not.toBeNull();
    if (!replayPayload) return;
    await finalizeAutoReflectionPayload(
      agentId,
      replayConv,
      replayPayload.payloadPath,
      replayPayload.endSnapshotLine,
      true,
    );

    const multi = await buildMultiReflectionPayload({
      agentId,
      selectionPolicy: {
        mode: "explicit-conversations",
        conversationIds: [replayConv, freshConv],
      },
    });
    expect(multi).not.toBeNull();
    if (!multi) return;
    expect(
      multi.manifest.transcripts.map((slice) => [
        slice.conversation_id,
        slice.mode,
      ]),
    ).toEqual([
      [replayConv, "replay"],
      [freshConv, "unreflected"],
    ]);

    await finalizeMultiReflectionPayload(agentId, multi.manifest, true);

    const replayState = await getReflectionTranscriptState(agentId, replayConv);
    const freshState = await getReflectionTranscriptState(agentId, freshConv);
    expect(replayState.reflected_through_message_id).toBe("a-r");
    expect(replayState.steps_since_last_successful_reflection).toBe(0);
    expect(freshState.reflected_through_message_id).toBe("a-f");
    expect(freshState.steps_since_last_successful_reflection).toBe(0);
  });

  test("multi finalizer leaves cursors unchanged on failure", async () => {
    const conv = "conv-failure";
    await appendTranscriptDeltaJsonl(agentId, conv, [
      { kind: "user", id: "u1", text: "new", messageId: "u1" },
    ]);
    const multi = await buildMultiReflectionPayload({
      agentId,
      selectionPolicy: {
        mode: "explicit-conversations",
        conversationIds: [conv],
      },
    });
    expect(multi).not.toBeNull();
    if (!multi) return;

    await finalizeMultiReflectionPayload(agentId, multi.manifest, false);

    const state = await getReflectionTranscriptState(agentId, conv);
    expect(state.reflected_through_message_id).toBeUndefined();
    expect(state.steps_since_last_successful_reflection).toBe(0);
  });

  test("reflection payload preserves tool calls and bounds results", async () => {
    const longArgs = JSON.stringify({ pattern: "a".repeat(25_000) });
    const longResult = `BEGIN:${"x".repeat(3_000)}:END`;
    await appendTranscriptDeltaJsonl(agentId, conversationId, [
      { kind: "user", id: "u1", text: "run a search", messageId: "u1" },
      {
        kind: "tool_call",
        id: "tc1",
        toolCallId: "tc1",
        name: "Grep",
        argsText: longArgs,
        resultText: longResult,
        resultOk: true,
        phase: "finished",
      },
      {
        kind: "assistant",
        id: "a1",
        text: "Found results",
        phase: "finished",
        messageId: "a1",
      },
    ]);

    const payload = await buildAutoReflectionPayload(agentId, conversationId);
    expect(payload).not.toBeNull();
    if (!payload) return;

    const payloadText = await readFile(payload.payloadPath, "utf-8");
    const messages = JSON.parse(payloadText);

    const toolMsg = messages.find(
      (m: { tool_calls?: unknown[] }) => m.tool_calls,
    );
    expect(toolMsg).toBeDefined();
    expect(toolMsg.timestamp).toBeString();
    expect(toolMsg.tool_calls[0].id).toBe("tc1");
    expect(toolMsg.tool_calls[0].name).toBe("Grep");
    const normalizedArgs = toolMsg.tool_calls[0].args;
    expect(normalizedArgs).toBe(longArgs);
    expect(JSON.parse(normalizedArgs)).toBeObject();

    const toolResult = messages.find(
      (message: { role: string }) => message.role === "tool",
    );
    expect(toolResult).toEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "tc1",
        timestamp: expect.any(String),
      }),
    );
    expect(Array.from(toolResult.content)).toHaveLength(2_500);
    expect(toolResult.content).toStartWith("BEGIN:");
    expect(toolResult.content).toEndWith(":END");
    expect(messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: "run a search",
      }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content: "Found results",
      }),
    );
  });

  test("readReflectionAutoSelection validates and caps selector report", async () => {
    const selected = await readReflectionAutoSelection({
      selectionReport: JSON.stringify({
        selected_conversations: [
          { conversation_id: "conv-a", reason: "correction", priority: "high" },
          { conversation_id: "conv-a", reason: "duplicate", priority: "low" },
          {
            conversation_id: "conv-b",
            reason: "repo gotcha",
            priority: "medium",
          },
        ],
      }),
      candidates: {
        schema_version: 1,
        type: "auto_transcript_reflection_candidates",
        agent_id: agentId,
        created_at: new Date().toISOString(),
        max_selected: 1,
        instructions: "select",
        candidates: [
          {
            conversation_id: "conv-a",
            total_completed_turns: 3,
            reflected_completed_turns: 0,
            turns_since_last_successful_reflection: 3,
            has_unreflected_content: true,
            is_current_conversation: false,
            sources: ["unreflected"],
            search_scores: [],
            heuristic_score: 10,
          },
          {
            conversation_id: "conv-b",
            total_completed_turns: 3,
            reflected_completed_turns: 3,
            turns_since_last_successful_reflection: 0,
            has_unreflected_content: false,
            is_current_conversation: false,
            sources: ["search:coding-style"],
            search_scores: [],
            heuristic_score: 8,
          },
        ],
      },
    });

    expect(selected).toEqual([
      { conversation_id: "conv-a", reason: "correction", priority: "high" },
    ]);
  });
});
