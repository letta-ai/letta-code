import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "@/backend/backend";
import { localConversationKey } from "@/backend/local/local-conversation-key";
import { FakeHeadlessBackend } from "./fake-headless-backend";

test("completed turns bound replay, records and disk-backed conversation residency", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "headless-retention-"));
  const agentId = "agent-retention";
  const backend = new FakeHeadlessBackend(agentId, undefined, { storageDir });
  const store = backend["store"];
  const windows = store["localMessagesByConversationKey"];
  const api: Backend = backend;
  async function start() {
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
  try {
    const busy = await start();
    const busyIterator = busy.stream[Symbol.asyncIterator]();
    await busyIterator.next();
    const busyWindow = windows.get(
      localConversationKey(busy.conversation.id, agentId),
    );
    expect(busyWindow).toBeDefined();
    const turns = [];
    for (let i = 0; i < 1026; i++) {
      const { stream, run, conversation } = await start();
      for await (const _ of stream) void _;
      turns.push({ run, conversation });
    }
    const first = turns[0];
    const last = turns.at(-1);
    if (!first || !last) throw new Error("missing completed turns");
    expect(backend["runChunksByRunId"].size).toBe(33);
    expect(backend["runs"].size).toBe(1025);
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
    while (!(await busyIterator.next()).done) {}
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
  }
});
