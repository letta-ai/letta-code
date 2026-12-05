import { expect, test } from "bun:test";
import type { Backend, ConversationListBody } from "./backend";
import { searchConversationsForBackend } from "./conversation-search";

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
