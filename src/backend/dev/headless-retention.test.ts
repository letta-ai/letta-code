import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "@/backend/backend";
import { localConversationKey } from "@/backend/local/local-conversation-key";
import { FakeHeadlessBackend } from "./fake-headless-backend";

const agentId = "agent-retention";

async function start(backend: FakeHeadlessBackend) {
  const conversation = await backend.createConversation({
    agent_id: agentId,
  });
  const stream = await backend.createConversationMessageStream(
    conversation.id,
    {
      agent_id: agentId,
      messages: [{ role: "user", content: conversation.id }],
    },
  );
  const run = await backend.latestConversationRun(conversation.id);
  if (!run) throw new Error("missing run");
  return { stream, run, conversation };
}

test("completed turns bound replay and disk-backed conversation residency", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "headless-retention-"));
  const backend = new FakeHeadlessBackend(agentId, undefined, { storageDir });
  const store = backend["store"];
  const windows = store["localMessagesByConversationKey"];
  const api: Backend = backend;
  try {
    const busy = await start(backend);
    const busyIterator = busy.stream[Symbol.asyncIterator]();
    await busyIterator.next();
    const busyWindow = windows.get(
      localConversationKey(busy.conversation.id, agentId),
    );
    expect(busyWindow).toBeDefined();
    const turns = [];
    for (let i = 0; i < 34; i++) {
      const { stream, run, conversation } = await start(backend);
      for await (const _ of stream) void _;
      turns.push({ run, conversation });
    }
    const first = turns[0];
    const last = turns.at(-1);
    if (!first || !last) throw new Error("missing completed turns");
    expect(backend["runChunksByRunId"].size).toBe(33);
    expect(windows.size).toBe(24);
    expect(
      windows.has(localConversationKey(first.conversation.id, agentId)),
    ).toBe(false);
    expect(
      windows.get(localConversationKey(busy.conversation.id, agentId)),
    ).toBe(busyWindow);
    expect(
      backend["runChunksByRunId"].get(busy.run.id)?.length,
    ).toBeGreaterThan(0);
    expect(backend["runs"].has(busy.run.id)).toBe(true);
    const replay = await api.streamRunMessages(last.run.id, {
      starting_after: 1,
    });
    const replayed = [];
    for await (const chunk of replay) replayed.push(chunk);
    expect(replayed.at(-1)?.message_type).toBe("stop_reason");
    expect(
      JSON.stringify(store.listLocalMessages(first.conversation.id, agentId)),
    ).toContain(first.conversation.id);
    await backend.deleteConversation(last.conversation.id);
    expect(backend["completedRunIds"]).not.toContain(last.run.id);
    expect(
      windows.has(localConversationKey(last.conversation.id, agentId)),
    ).toBe(false);
    while (!(await busyIterator.next()).done) {}
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
  }
});

test("completed run records are bounded while an older run is active", async () => {
  const backend = new FakeHeadlessBackend(agentId);
  const busy = await start(backend);
  const draining = await start(backend);
  const iterator = draining.stream[Symbol.asyncIterator]();
  while (
    (await backend.latestConversationRun(draining.conversation.id))?.status ===
    "running"
  ) {
    if ((await iterator.next()).done)
      throw new Error("expected a terminal chunk before stream completion");
  }
  for (let i = 0; i < 1026; i++) {
    const { stream } = await start(backend);
    for await (const chunk of stream) void chunk;
  }
  expect(backend["runs"].size).toBe(1025);
  expect(
    await backend.latestConversationRun(draining.conversation.id),
  ).toBeNull();
  await expect(
    backend.deleteConversation(draining.conversation.id),
  ).rejects.toThrow("response stream");
  while (!(await iterator.next()).done) {}
  await backend.deleteConversation(draining.conversation.id);
  expect(
    (await backend.latestConversationRun(busy.conversation.id))?.status,
  ).toBe("running");
  for await (const chunk of busy.stream) void chunk;
});
