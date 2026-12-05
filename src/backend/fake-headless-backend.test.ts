import { describe, expect, test } from "bun:test";
import { APIUserAbortError } from "@letta-ai/letta-client/core/error";
import type { ConversationMessageCreateBody } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { DeterministicToolCallExecutor } from "@/backend/dev/headless-turn-executor";
import {
  type ProviderStreamAdapter,
  ProviderTurnExecutor,
  type ProviderTurnInput,
  providerLettaChunk,
} from "@/backend/dev/provider-turn-executor";
import { TURN_DID_NOT_COMPLETE } from "@/constants";

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

class RecordingProviderAdapter implements ProviderStreamAdapter {
  input: ProviderTurnInput | undefined;

  async *stream(input: ProviderTurnInput) {
    this.input = input;
    yield providerLettaChunk({
      message_type: "stop_reason",
      stop_reason: "end_turn",
    } as never);
  }
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class PromptGatedBackend extends FakeHeadlessBackend {
  readonly promptEntered = deferred();
  readonly promptGate = deferred();
  private gateArmed = true;

  protected override async resolveSystemPromptForTurn(input: unknown) {
    if (this.gateArmed) {
      this.gateArmed = false;
      this.promptEntered.resolve();
      await this.promptGate.promise;
    }
    return super.resolveSystemPromptForTurn(input as never);
  }
}

class DeferredExecutor {
  readonly entered = deferred();
  readonly gate = deferred();
  lastController: AbortController | undefined;
  private gateArmed = true;

  constructor(private readonly inner: ProviderTurnExecutor) {}

  async execute(input: Parameters<ProviderTurnExecutor["execute"]>[0]) {
    if (this.gateArmed) {
      this.gateArmed = false;
      this.entered.resolve();
      await this.gate.promise;
    }
    const stream = await this.inner.execute(input);
    this.lastController = stream.controller as AbortController;
    return stream;
  }
}

describe("FakeHeadlessBackend", () => {
  test("closing an in-progress stream cancels the run and frees the conversation", async () => {
    const agentId = "agent-fake-headless";
    const backend = new FakeHeadlessBackend(agentId);
    const conversation = await backend.createConversation({
      agent_id: agentId,
    });
    const body: ConversationMessageCreateBody = {
      agent_id: agentId,
      messages: [{ role: "user", content: "ping" }],
    };
    const stream = await backend.createConversationMessageStream(
      conversation.id,
      body,
    );
    const iterator = stream[Symbol.asyncIterator]();

    expect((await iterator.next()).value?.message_type).toBe(
      "assistant_message",
    );
    await iterator.return?.();

    expect(stream.controller.signal.aborted).toBe(true);
    expect((await backend.latestConversationRun(conversation.id))?.status).toBe(
      "cancelled",
    );
    const nextStream = await backend.createConversationMessageStream(
      conversation.id,
      body,
    );
    expect(await collect(nextStream)).toContainEqual(
      expect.objectContaining({
        message_type: "stop_reason",
        stop_reason: "end_turn",
      }),
    );
  });

  test("scopes active runs by agent when two agents share a conversation id", async () => {
    const backend = new FakeHeadlessBackend("agent-a");
    const runs = (
      backend as unknown as {
        runs: Map<string, { agent_id: string; status: string }>;
      }
    ).runs;
    const runFor = (agentId: string) =>
      [...runs.values()].find((run) => run.agent_id === agentId);

    await backend.createConversationMessageStream("default", {
      agent_id: "agent-a",
      messages: [{ role: "user", content: "from a" }],
    } as ConversationMessageCreateBody);
    await backend.createConversationMessageStream("default", {
      agent_id: "agent-b",
      messages: [{ role: "user", content: "from b" }],
    } as ConversationMessageCreateBody);
    expect(runFor("agent-a")?.status).toBe("running");
    expect(runFor("agent-b")?.status).toBe("running");

    await backend.cancelConversation("agent-b");
    expect(runFor("agent-b")?.status).toBe("cancelled");
    expect(runFor("agent-a")?.status).toBe("running");

    await expect(
      backend.createConversationMessageStream("default", {
        agent_id: "agent-a",
        messages: [{ role: "user", content: "again" }],
      } as ConversationMessageCreateBody),
    ).rejects.toThrow("already has an active run");
  });

  test("rejects a pre-aborted send before persisting input or starting a run", async () => {
    const backend = new FakeHeadlessBackend("agent-fake-headless");
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      backend.createConversationMessageStream(
        conversation.id,
        {
          agent_id: "agent-fake-headless",
          messages: [{ role: "user", content: "aborted input" }],
        } as ConversationMessageCreateBody,
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    const page = await backend.listConversationMessages(conversation.id, {
      agent_id: "agent-fake-headless",
    });
    expect(JSON.stringify(page)).not.toContain("aborted input");

    const chunks = await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "after" }],
      } as ConversationMessageCreateBody),
    );
    expect(JSON.stringify(chunks)).toContain("pong");
  });

  test("a cancel during provider startup aborts the late controller and rejects as a user abort", async () => {
    const executor = new DeferredExecutor(
      new ProviderTurnExecutor(new RecordingProviderAdapter()),
    );
    const backend = new FakeHeadlessBackend("agent-fake-headless", executor);
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });

    const controller = new AbortController();
    const send = backend.createConversationMessageStream(
      conversation.id,
      {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "slow provider" }],
      } as ConversationMessageCreateBody,
      { signal: controller.signal },
    );
    send.catch(() => {});

    await executor.entered.promise;
    controller.abort();
    await backend.cancelConversation(conversation.id);
    executor.gate.resolve();

    await expect(send).rejects.toBeInstanceOf(APIUserAbortError);
    const controllers = (
      backend as unknown as {
        runControllerByRunId: Map<string, AbortController>;
      }
    ).runControllerByRunId;
    expect(controllers.size).toBe(0);

    const chunks = await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "after" }],
      } as ConversationMessageCreateBody),
    );
    expect(JSON.stringify(chunks)).toContain("end_turn");
  });

  test("a signal abort preempts a hung prompt prep instead of wedging the send", async () => {
    const backend = new PromptGatedBackend("agent-fake-headless");
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });

    const controller = new AbortController();
    const send = backend.createConversationMessageStream(
      conversation.id,
      {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "hung prep" }],
      } as ConversationMessageCreateBody,
      { signal: controller.signal },
    );
    send.catch(() => {});

    await backend.promptEntered.promise;
    controller.abort();
    await expect(
      Promise.race([
        send,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("send wedged on hung prep")), 500),
        ),
      ]),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    backend.promptGate.resolve();
    const chunks = await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "after" }],
      } as ConversationMessageCreateBody),
    );
    expect(JSON.stringify(chunks)).toContain("pong");
  });

  test("a backend-only cancel preempts a hung provider startup and aborts the late controller", async () => {
    const executor = new DeferredExecutor(
      new ProviderTurnExecutor(new RecordingProviderAdapter()),
    );
    const backend = new FakeHeadlessBackend("agent-fake-headless", executor);
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });

    const send = backend.createConversationMessageStream(conversation.id, {
      agent_id: "agent-fake-headless",
      messages: [{ role: "user", content: "hung provider" }],
    } as ConversationMessageCreateBody);
    send.catch(() => {});

    await executor.entered.promise;
    await backend.cancelConversation(conversation.id);
    await expect(
      Promise.race([
        send,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("send wedged on hung provider startup")),
            500,
          ),
        ),
      ]),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    executor.gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(executor.lastController?.signal.aborted).toBe(true);
    const controllers = (
      backend as unknown as {
        runControllerByRunId: Map<string, AbortController>;
      }
    ).runControllerByRunId;
    expect(controllers.size).toBe(0);

    const chunks = await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "after" }],
      } as ConversationMessageCreateBody),
    );
    expect(JSON.stringify(chunks)).toContain("end_turn");
  });

  test("settles orphaned tool calls from an interrupted turn before the next turn", async () => {
    const backend = new FakeHeadlessBackend(
      "agent-fake-headless",
      new DeterministicToolCallExecutor(),
      { strictAgentAccess: false, strictConversationAccess: false },
    );
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });

    await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "use a tool" }],
      } as ConversationMessageCreateBody),
    );

    const storeBefore = (
      backend as unknown as {
        store: { listLocalMessages: (id: string) => unknown[] };
      }
    ).store.listLocalMessages(conversation.id);
    const messagesBefore = storeBefore as Array<{
      role: string;
      content?: Array<{ type: string; id?: string }>;
      toolCallId?: string;
    }>;
    const orphanedCallIds = messagesBefore
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content ?? [])
      .filter((c) => c.type === "toolCall")
      .map((c) => c.id ?? "");
    const existingResultIds = messagesBefore
      .filter((m) => m.role === "toolResult")
      .map((m) => m.toolCallId ?? "");
    const unsettled = orphanedCallIds.filter(
      (id) => !existingResultIds.includes(id),
    );
    expect(unsettled.length).toBe(1);

    await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "second turn" }],
      } as ConversationMessageCreateBody),
    );

    const storeAfter = (
      backend as unknown as {
        store: { listLocalMessages: (id: string) => unknown[] };
      }
    ).store.listLocalMessages(conversation.id);
    const messagesAfter = storeAfter as Array<{
      role: string;
      content?: Array<{ type: string; text?: string }>;
      toolCallId?: string;
    }>;
    const settledResult = messagesAfter.find(
      (m) =>
        m.role === "toolResult" &&
        unsettled.includes(m.toolCallId ?? "") &&
        m.content?.some((c) => c.text === TURN_DID_NOT_COMPLETE),
    );
    expect(settledResult).toBeDefined();
  });

  test("keeps approval turns open when a tool call is emitted", async () => {
    const backend = new FakeHeadlessBackend(
      "agent-fake-headless",
      new DeterministicToolCallExecutor(),
    );
    const conversation = await backend.createConversation({
      agent_id: "agent-fake-headless",
    });
    const chunks = await collect(
      await backend.createConversationMessageStream(conversation.id, {
        agent_id: "agent-fake-headless",
        messages: [{ role: "user", content: "use a tool" }],
      } as ConversationMessageCreateBody),
    );
    expect(
      chunks.map((chunk) => (chunk as { message_type?: string }).message_type),
    ).toEqual(["approval_request_message", "stop_reason"]);
    expect(
      (chunks.at(-1) as { stop_reason?: string } | undefined)?.stop_reason,
    ).toBe("requires_approval");
  });
});
