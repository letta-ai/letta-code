import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { HeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { LocalBackend } from "./local-backend";
import { LocalStore } from "./local-store";

test("deletion waits for stream persistence and forgets the transcript and completed runs", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "conversation-delete-"));
  try {
    const backend = new LocalBackend({
      storageDir,
      memfsEnabled: false,
      executor: {
        async execute() {
          return {
            controller: new AbortController(),
            async *[Symbol.asyncIterator]() {
              yield { message_type: "stop_reason", stop_reason: "end_turn" };
            },
          } as unknown as Stream<LettaStreamingResponse>;
        },
      },
    });
    const options = { model: "openai/gpt-5.6-luna", system: "test" };
    const first = await backend.createEphemeralConversation(options);
    const sibling = await backend.createEphemeralConversation(options);
    await expect(backend.deleteConversation("default")).rejects.toThrow(
      "default",
    );
    await expect(backend.deleteConversation("missing")).rejects.toThrow();
    const stream = await backend.createConversationMessageStream(first.id, {
      messages: [{ role: "user", content: "hello" }],
    });
    await expect(backend.deleteConversation(first.id)).rejects.toThrow(
      "active run",
    );
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const run = await backend.latestConversationRun(first.id);
    if (!run) throw Error("missing run");
    expect(run.status).toBe("completed");
    await expect(backend.deleteConversation(first.id)).rejects.toThrow(
      "response stream",
    );
    await iterator.next();
    await backend.deleteConversation(first.id);
    expect(await backend.latestConversationRun(first.id)).toBeNull();
    await expect(backend.retrieveRun(run.id)).rejects.toThrow();
    await expect(backend.streamRunMessages(run.id, {})).rejects.toThrow();
    const reopened = new LocalBackend({ storageDir, memfsEnabled: false });
    await expect(reopened.retrieveConversation(first.id)).rejects.toThrow();
    expect((await reopened.retrieveConversation(sibling.id)).id).toBe(
      sibling.id,
    );
  } finally {
    rmSync(storageDir, { force: true, recursive: true });
  }
});

test("removes only the named conversation and its indexed messages from a reopened store", () => {
  const storageDir = mkdtempSync(join(tmpdir(), "named-delete-"));
  try {
    const agent = "agent-local";
    const store = new LocalStore(agent, { storageDir });
    function createWithMessage() {
      const conversation = store.createConversation({ agent_id: agent });
      store.appendTurnInput(conversation.id, {
        messages: [{ role: "user", content: "test" }],
      });
      const [message] = store.listConversationMessages(conversation.id);
      if (!message) throw Error("missing test message");
      return { id: conversation.id, message: message.id };
    }
    const first = createWithMessage();
    const sibling = createWithMessage();
    const reader = new LocalStore(agent, {
      storageDir,
      strictConversationAccess: true,
    });
    expect(reader.retrieveMessage(first.message)).toHaveLength(1);
    reader.deleteConversation(first.id);
    expect(() => reader.retrieveMessage(first.message)).toThrow();
    expect(reader.retrieveMessage(sibling.message)).toHaveLength(1);
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
  }
});

test("completed run timestamps advance after purging another conversation's history", async () => {
  const backend = new HeadlessBackend("agent-test");
  const first = await backend.createConversation({ agent_id: "agent-test" });
  const second = await backend.createConversation({ agent_id: "agent-test" });
  async function complete(id: string) {
    const stream = await backend.createConversationMessageStream(id, {
      messages: [{ role: "user", content: "ping" }],
    });
    for await (const _ of stream) {
    }
    const run = await backend.latestConversationRun(id);
    if (!run?.completed_at) throw Error("missing completion timestamp");
    return Date.parse(run.completed_at);
  }
  await complete(first.id);
  await complete(first.id);
  await complete(first.id);
  const before = await complete(second.id);
  await backend.deleteConversation(first.id);
  expect(await complete(second.id)).toBeGreaterThan(before);
});

test("deleting a cancelled startup still aborts the late executor stream", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Stream<LettaStreamingResponse>>();
  const backend = new HeadlessBackend("agent-test", {
    execute: async () => {
      started.resolve();
      return finish.promise;
    },
  });
  const conversation = await backend.createConversation({
    agent_id: "agent-test",
  });
  const startup = backend.createConversationMessageStream(conversation.id, {
    messages: [{ role: "user", content: "ping" }],
  });
  await started.promise;
  const cancelling = backend.cancelConversation(conversation.id);
  await backend.deleteConversation(conversation.id);
  await cancelling;
  await expect(startup).rejects.toThrow();
  const controller = new AbortController();
  finish.resolve({ controller } as Stream<LettaStreamingResponse>);
  await new Promise((resolve) => setImmediate(resolve));
  expect(controller.signal.aborted).toBe(true);
});
