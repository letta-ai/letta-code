import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { ACTING_USER_ID_HEADER } from "@/agent/acting-user";
import { getBackend } from "@/backend";
import { createBuffers } from "@/cli/helpers/accumulator";
import { settingsManager } from "@/settings-manager";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { titleUntitledConversation } from "./conversation-title";
import { createRuntime } from "./lifecycle";
import { finalizeHandledRecoveryTurn } from "./recovered-turn-finalizer";
import { LocalListenerTransport } from "./transport";
import { createTurnCorrelation } from "./turn-correlation";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import {
  createQueuedTurnConsumer,
  createTurnFinalizer,
} from "./turn-finalizer";
import type { IncomingMessage } from "./types";

const backend = getBackend();
const id = "conv-title";
const actor = "user-title";
const options = { headers: { [ACTING_USER_ID_HEADER]: actor } };
const originalBase = process.env.LETTA_BASE_URL;
let summaryModel: string | undefined;
let conversationModel: string | null;
let summary: string | null;
let renameDuringGeneration: boolean;
let actingUserHeaders: (string | null)[];
let requests: string[];
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  summary = null;
  summaryModel = undefined;
  conversationModel = "openai/gpt-4o";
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
      const body = (await request.json()) as {
        messages: unknown;
        model: string;
      };
      summaryModel = body.model;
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
      ({ summary, model: conversationModel }) as Awaited<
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

test.each(["cached", "retrieved"] as const)(
  "uses the %s agent's BYOK model when the conversation inherits it",
  async (source) => {
    conversationModel = null;
    const agent = { model: "lc-example/model" };
    const retrieve = spyOn(backend, "retrieveAgent").mockResolvedValue(
      agent as Awaited<ReturnType<typeof backend.retrieveAgent>>,
    );
    await titleUntitledConversation(
      id,
      actor,
      "agent-title",
      source === "cached" ? agent : null,
    );
    expect(summaryModel).toBe(agent.model);
    if (source === "cached") expect(retrieve).not.toHaveBeenCalled();
    else
      expect(retrieve).toHaveBeenCalledWith("agent-title", undefined, options);
  },
);

test("overlapping turns summarize once and release the guard afterward", async () => {
  await Promise.all([
    titleUntitledConversation(id, actor),
    titleUntitledConversation(id, actor),
  ]);
  expect(backend.updateConversation).toHaveBeenCalledTimes(1);
  await titleUntitledConversation(id, actor);
  expect(backend.updateConversation).toHaveBeenCalledTimes(2);
});

test.each(["queued continuation", "approval recovery"] as const)(
  "titles a finalized %s with its final acting user",
  async (path) => {
    const agentId = "agent-title";
    const runtime = getOrCreateScopedRuntime(createRuntime(), agentId, id);
    const turnLease = runtime.turnLifecycle.begin({
      origin: path === "approval recovery" ? "approval_recovery" : "message",
      workingDirectory: process.cwd(),
    });
    const socket = new LocalListenerTransport();
    const ownership = createTurnDurabilityOwnership();
    const input: IncomingMessage = {
      type: "message",
      agentId,
      conversationId: id,
      actingUserId: actor,
      messages: [{ role: "user", content: "A" }],
    };
    ownership.recordInput(input);
    const { finishTurn } = createTurnFinalizer({
      runtime,
      socket,
      ownership,
      turnLease,
      turnCorrelation: createTurnCorrelation(runtime, input, "batch"),
      buffers: createBuffers(agentId),
      agentId,
      conversationId: id,
    });
    const written = new Promise<void>((resolve) => {
      spyOn(backend, "updateConversation").mockImplementation(async () => {
        resolve();
        return {} as Awaited<ReturnType<typeof backend.updateConversation>>;
      });
    });
    if (path === "queued continuation") {
      await createQueuedTurnConsumer({
        parkedInput: input,
        turnToolContextId: null,
        runtime,
        ownership,
        interruptedRevisionRef: { current: undefined },
        recoveryEvidenceWriter: () => "revision",
      }).onConsumeQueuedTurn({ ...input, actingUserId: "user-B" });
      finishTurn({ stopReason: "end_turn", agentId, conversationId: id });
    } else {
      finalizeHandledRecoveryTurn(
        runtime,
        socket,
        {
          drainResult: { stopReason: "end_turn" },
          agentId,
          conversationId: id,
          turnId: "approval-batch",
        },
        finishTurn,
      );
    }
    await written;
    const expectedActor = path === "queued continuation" ? "user-B" : actor;
    expect(actingUserHeaders).toEqual([expectedActor, expectedActor]);
    expect(backend.updateConversation).toHaveBeenCalledWith(
      id,
      { summary: "Generated title" },
      { headers: { [ACTING_USER_ID_HEADER]: expectedActor } },
    );
  },
);
