import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend, ConversationListBody } from "./backend";
import { searchConversationsForBackend } from "./conversation-search";
import { LocalBackend } from "./local/local-backend";
import { LocalStore } from "./local/local-store";

function pagedBackend(pages: Record<string, string[]>) {
  const cursors: Array<string | null | undefined> = [];
  const backend = {
    capabilities: { localModelCatalog: true },
    async listConversations(body?: ConversationListBody) {
      cursors.push(body?.after);
      if (cursors.length > 5) throw new Error("Cursor failed to advance");
      return (pages[body?.after ?? ""] ?? []).map((id) => ({
        id,
        summary: id,
      }));
    },
  } as unknown as Backend;
  return { backend, cursors };
}

test.each([0, -1])(
  "limit %i returns before listing conversations",
  async (limit) => {
    const { backend, cursors } = pagedBackend({ "": ["a", "aa"] });
    expect(
      await searchConversationsForBackend({ query: "a", limit }, backend),
    ).toEqual([]);
    expect(cursors).toHaveLength(0);
  },
);

test("ranks across capped, overlapping pages and stops at a repeated cursor", async () => {
  const { backend, cursors } = pagedBackend({
    "": ["red"],
    red: ["red", "blue"],
    blue: ["red blue", "red"],
  });
  const results = await searchConversationsForBackend(
    { query: "red blue", limit: 4 },
    backend,
  );
  expect(results.map(({ conversation }) => conversation.id)).toEqual([
    "red blue",
    "red",
    "blue",
  ]);
  expect(cursors).toEqual([undefined, "red", "blue"]);
});

test("ranks the agent's full local history with one store listing", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "local-summary-search-"));
  const listings = spyOn(LocalStore.prototype, "listConversations");
  try {
    const backend = new LocalBackend({ storageDir, memfsEnabled: false });
    const other = await backend.createAgent({ name: "Other" });
    await backend.createConversation({
      agent_id: other.id,
      summary: "red blue",
    });
    const agent = await backend.createAgent({ name: "Search" });
    const best = await backend.createConversation({
      agent_id: agent.id,
      summary: "red blue",
    });
    for (let i = 0; i < 3; i++) {
      await backend.createConversation({ agent_id: agent.id, summary: "red" });
    }
    listings.mockClear();
    const results = await searchConversationsForBackend(
      { agent_id: agent.id, query: "red blue", limit: 1 },
      backend,
    );
    expect(results.map(({ conversation }) => conversation.id)).toEqual([
      best.id,
    ]);
    expect(listings).toHaveBeenCalledTimes(1);
  } finally {
    listings.mockRestore();
    rmSync(storageDir, { recursive: true, force: true });
  }
});
