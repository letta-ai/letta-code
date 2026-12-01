import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { ACTING_USER_ID_HEADER } from "@/agent/acting-user";
import { getBackend } from "@/backend";
import { settingsManager } from "@/settings-manager";
import { titleUntitledConversation } from "./conversation-title";

const backend = getBackend();
const id = "conv-title";
const actor = "user-title";
const options = { headers: { [ACTING_USER_ID_HEADER]: actor } };
const originalBase = process.env.LETTA_BASE_URL;
let summary: string | null;
let renameDuringGeneration: boolean;
let actingUserHeaders: (string | null)[];
let requests: string[];
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  summary = null;
  renameDuringGeneration = false;
  requests = [];
  actingUserHeaders = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      actingUserHeaders.push(request.headers.get(ACTING_USER_ID_HEADER));
      if (path === "/v1/providers") return new Response(null, { status: 500 });
      expect(path).toBe(`/v1/conversations/${id}/summarize`);
      const body = (await request.json()) as { messages: unknown };
      expect(body.messages).toEqual([{ role: "user", content: "Fix a title" }]);
      if (renameDuringGeneration) summary = "My title";
      return Response.json({ summary: "Generated title" });
    },
  });
  process.env.LETTA_BASE_URL = server.url.origin;
  spyOn(settingsManager, "getSettings").mockReturnValue({
    autoConversationTitles: true,
  } as ReturnType<typeof settingsManager.getSettings>);
  spyOn(backend, "retrieveConversation").mockImplementation(
    async () =>
      ({ summary, model: "openai/gpt-4o" }) as Awaited<
        ReturnType<typeof backend.retrieveConversation>
      >,
  );
  spyOn(backend, "listConversationMessages").mockResolvedValue([
    {
      message_type: "user_message",
      content: "<system-reminder>hidden</system-reminder>",
    },
    { message_type: "user_message", content: "Fix a title" },
  ] as unknown as Awaited<ReturnType<typeof backend.listConversationMessages>>);
  spyOn(backend, "updateConversation").mockImplementation(
    async () => ({}) as Awaited<ReturnType<typeof backend.updateConversation>>,
  );
});

afterEach(() => {
  mock.restore();
  server.stop(true);
  if (originalBase === undefined) delete process.env.LETTA_BASE_URL;
  else process.env.LETTA_BASE_URL = originalBase;
});

test("writes a scoped title when provider discovery fails", async () => {
  await titleUntitledConversation(id, actor);
  expect(requests).toEqual([
    "/v1/providers",
    `/v1/conversations/${id}/summarize`,
  ]);
  expect(actingUserHeaders).toEqual([actor, actor]);
  expect(backend.retrieveConversation).toHaveBeenCalledWith(id, options);
  expect(backend.listConversationMessages).toHaveBeenCalledWith(
    id,
    expect.anything(),
    options,
  );
  expect(backend.updateConversation).toHaveBeenCalledWith(
    id,
    { summary: "Generated title" },
    options,
  );
});

test("explicit null suppresses the environment acting user on every request", async () => {
  const previous = process.env.LETTA_ACTING_USER_ID;
  process.env.LETTA_ACTING_USER_ID = "environment-user";
  try {
    await titleUntitledConversation(id, null);
    expect(requests).toEqual([
      "/v1/providers",
      `/v1/conversations/${id}/summarize`,
    ]);
    expect(actingUserHeaders).toEqual([null, null]);
    expect(backend.retrieveConversation).toHaveBeenNthCalledWith(
      1,
      id,
      undefined,
    );
    expect(backend.retrieveConversation).toHaveBeenNthCalledWith(
      2,
      id,
      undefined,
    );
    expect(backend.listConversationMessages).toHaveBeenCalledWith(
      id,
      expect.anything(),
      undefined,
    );
    expect(backend.updateConversation).toHaveBeenCalledWith(
      id,
      { summary: "Generated title" },
      undefined,
    );
  } finally {
    if (previous === undefined) delete process.env.LETTA_ACTING_USER_ID;
    else process.env.LETTA_ACTING_USER_ID = previous;
  }
});

test("preserves a manual rename during generation", async () => {
  renameDuringGeneration = true;
  await titleUntitledConversation(id, actor);
  expect(summary).toBe("My title");
  expect(backend.updateConversation).not.toHaveBeenCalled();
});

test("skips a conversation with a title", async () => {
  summary = "Existing";
  await titleUntitledConversation(id, actor);
  expect(backend.listConversationMessages).not.toHaveBeenCalled();
});

test("skips default conversations and disabled generation", async () => {
  await titleUntitledConversation("default", actor);
  spyOn(settingsManager, "getSettings").mockReturnValue({
    autoConversationTitles: false,
  } as ReturnType<typeof settingsManager.getSettings>);
  await titleUntitledConversation(id, actor);
  expect(backend.retrieveConversation).not.toHaveBeenCalled();
});
