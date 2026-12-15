import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type {
  ConversationMessageCreateBody,
  ConversationMessageListBody,
} from "@/backend";
import { toPiMessages } from "@/backend/dev/pi-messages";
import {
  emptyLocalUsage,
  type LocalAssistantMessage,
} from "@/backend/local/local-message";
import { LocalStore } from "@/backend/local/local-store";
import {
  attachLocalMessage,
  markLocalStateChunkOnly,
} from "@/backend/local/local-stream-chunks";
import { asSdkToolReturn } from "@/tools/tool-return-content";
import type { AudioContent } from "@/utils/audio-media";

const temporaryDirectories: string[] = [];

async function createStorageDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "local-message-correlation-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

describe("local segment identity", () => {
  test("keeps identical responses distinct across a restart with existing history", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-repeated-responses";
    const ids: string[] = [];
    for (let turn = 0; turn < 2; turn++) {
      const store = new LocalStore(agentId, { storageDir });
      store.appendTurnInput("default", {
        agent_id: agentId,
        messages: [{ role: "user", content: "again" }],
      } as ConversationMessageCreateBody);
      const live = store.appendStreamChunk("default", agentId, {
        message_type: "assistant_message",
        content: [{ type: "text", text: "identical" }],
      } as LettaStreamingResponse);
      ids.push("id" in live ? live.id : "");
      store.appendStreamChunk("default", agentId, {
        message_type: "stop_reason",
        stop_reason: "end_turn",
      });
    }
    const canonical = new LocalStore(agentId, { storageDir })
      .listConversationMessages("default", { agent_id: agentId, order: "asc" })
      .filter((row) => row.message_type === "assistant_message");
    expect(ids).toEqual(canonical.map((row) => row.id));
    expect(new Set(ids).size).toBe(2);
  });
});

describe("local user message correlation", () => {
  test("preserves audio in user and tool history across restart and omits it only for pi", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-audio";
    const store = new LocalStore(agentId, { storageDir });
    const audio: AudioContent = {
      type: "audio",
      source: {
        type: "base64",
        media_type: "audio/pcm",
        data: "AAE=",
        sample_rate: 16000,
      },
    };
    const content = asSdkToolReturn([audio]);
    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [{ role: "user", content }],
    } as ConversationMessageCreateBody);
    store.appendStreamChunk("default", agentId, {
      message_type: "approval_request_message",
      tool_call: { tool_call_id: "read-audio", name: "Read", arguments: "{}" },
    } as LettaStreamingResponse);
    store.appendStreamChunk("default", agentId, {
      message_type: "stop_reason",
      stop_reason: "requires_approval",
    });
    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [
        {
          type: "approval",
          approvals: [
            {
              type: "tool",
              status: "success",
              tool_call_id: "read-audio",
              tool_return: content,
            },
          ],
        },
      ],
    } as ConversationMessageCreateBody);
    const reloaded = new LocalStore(agentId, { storageDir });
    const messages = reloaded.listLocalMessages("default", agentId);
    const projected = toPiMessages(messages);
    for (const role of ["user", "toolResult"]) {
      expect(
        projected.find((message) => message.role === role)?.content,
      ).toEqual([
        { type: "text", text: expect.stringContaining("Audio omitted") },
      ]);
      expect(
        messages.find((message) => message.role === role)?.content,
      ).toEqual([audio]);
    }
    expect(
      reloaded.listConversationMessages("default", {
        agent_id: agentId,
        order: "asc",
      }),
    ).toMatchObject([
      { message_type: "user_message", content: [audio] },
      { message_type: "approval_request_message" },
      { message_type: "tool_return_message", tool_return: [audio] },
    ]);
  });

  test("preserves the inbound otid through projection and transcript reload", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-correlation";
    const otid = "desktop-user-message-1";
    const clientMessageId = "transport-user-message-1";
    const store = new LocalStore(agentId, { storageDir });

    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hello" }],
          otid,
          client_message_id: clientMessageId,
        },
      ],
    } as unknown as ConversationMessageCreateBody);

    expect(store.listLocalMessages("default", agentId)).toEqual([
      expect.objectContaining({ role: "user", otid }),
    ]);
    expect(
      store.listConversationMessages("default", {
        agent_id: agentId,
        order: "asc",
      } as ConversationMessageListBody),
    ).toEqual([
      expect.objectContaining({ message_type: "user_message", otid }),
    ]);

    const reloaded = new LocalStore(agentId, { storageDir });
    expect(
      reloaded.listConversationMessages("default", {
        agent_id: agentId,
        order: "asc",
      } as ConversationMessageListBody),
    ).toEqual([
      expect.objectContaining({ message_type: "user_message", otid }),
    ]);
  });
});

describe("local transcript residency", () => {
  function conversationMessagesPath(
    storageDir: string,
    conversationKey: string,
  ): string {
    return join(
      storageDir,
      "conversations",
      Buffer.from(conversationKey).toString("base64url"),
      "messages.jsonl",
    );
  }

  function appendTurn(
    store: LocalStore,
    agentId: string,
    text: string,
    conversationId = "default",
  ): void {
    store.appendTurnInput(conversationId, {
      agent_id: agentId,
      messages: [{ role: "user", content: text }],
    } as ConversationMessageCreateBody);
    store.appendStreamChunk(conversationId, agentId, {
      message_type: "assistant_message",
      content: [{ type: "text", text: `reply: ${text}` }],
    } as LettaStreamingResponse);
    store.appendStreamChunk(conversationId, agentId, {
      message_type: "stop_reason",
      stop_reason: "end_turn",
    });
  }

  test("full-history, tail, and retrieve reads agree past the resident floor", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-paging";
    const store = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 4,
    });
    for (let turn = 0; turn < 6; turn += 1) {
      appendTurn(store, agentId, `turn-${turn}`);
    }

    const allLocal = store.listLocalMessages("default", agentId);
    expect(allLocal).toHaveLength(12);
    expect(allLocal[0]?.role).toBe("user");
    expect(allLocal.at(-1)?.role).toBe("assistant");

    const ascending = store.listConversationMessages("default", {
      agent_id: agentId,
      order: "asc",
    } as ConversationMessageListBody);
    const userRows = ascending.filter(
      (row) => row.message_type === "user_message",
    );
    expect(userRows).toHaveLength(6);
    expect(userRows[0]?.id).toBe(allLocal[0]?.id);

    const tail = store.listConversationMessages("default", {
      agent_id: agentId,
      order: "desc",
      limit: 2,
    } as ConversationMessageListBody);
    expect(tail.map((row) => row.id)).toEqual(
      ascending
        .slice(-2)
        .reverse()
        .map((row) => row.id),
    );

    const evictedLocalId = allLocal[0]?.id;
    if (!evictedLocalId) throw new Error("Expected a first message");
    const retrieved = store.retrieveMessage(evictedLocalId);
    expect(retrieved.map((row) => row.id)).toContain(evictedLocalId);
    const evictedAssistantRow = ascending.find(
      (row) => row.message_type === "assistant_message",
    );
    if (!evictedAssistantRow) {
      throw new Error("Expected an assistant row");
    }
    expect(
      store.retrieveMessage(evictedAssistantRow.id).map((row) => row.id),
    ).toEqual([evictedAssistantRow.id]);

    const reloaded = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 4,
    });
    expect(reloaded.listLocalMessages("default", agentId)).toEqual(allLocal);
  });

  test("first append validates the unparsed transcript head before writing", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-append";
    const store = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 4,
    });
    appendTurn(store, agentId, `bulk-${"x".repeat(96 * 1024)}`);
    for (let turn = 0; turn < 3; turn += 1) {
      appendTurn(store, agentId, `turn-${turn}`);
    }

    const messagesPath = conversationMessagesPath(
      storageDir,
      `default:${agentId}`,
    );
    const original = await readFile(messagesPath, "utf8");
    const firstNewline = original.indexOf("\n");
    const corrupted = `{corrupt-session-header\n${original.slice(firstNewline + 1)}`;
    await writeFile(messagesPath, corrupted);

    const paged = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 4,
    });
    expect(() =>
      paged.appendTurnInput("default", {
        agent_id: agentId,
        messages: [{ role: "user", content: "after corruption" }],
      } as ConversationMessageCreateBody),
    ).toThrow();
    expect(() =>
      paged.appendTurnInput("default", {
        agent_id: agentId,
        messages: [{ role: "user", content: "retry" }],
      } as ConversationMessageCreateBody),
    ).toThrow();
    const after = await readFile(messagesPath, "utf8");
    expect(after).toBe(corrupted);
  });

  test("drops the stale resident window when another store compacts the conversation", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-external-compact";
    const store1 = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 100,
    });
    for (let turn = 0; turn < 6; turn += 1) {
      appendTurn(store1, agentId, `turn-${turn}`);
    }

    const store2 = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 100,
    });
    const before = store2.listLocalMessages("default", agentId);
    const result = store2.compactConversationAll({
      conversationId: "default",
      agentId,
      summary: "summary text",
      packedSummary: "packed summary",
      remainingMessages: before.slice(-4),
    });
    expect(result.numMessagesAfter).toBe(5);

    const fromStore1 = store1.listLocalMessages("default", agentId);
    expect(fromStore1[0]?.id).toBe(result.summaryMessage.id);
    expect(fromStore1.length).toBe(5);
    expect(fromStore1.some((message) => message.id === before[0]?.id)).toBe(
      false,
    );
  });

  test("keeps an aborted tool call's synthetic result next to its call", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-esc-settlement";
    const store = new LocalStore(agentId, { storageDir });
    appendTurn(store, agentId, "turn-0");
    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [{ role: "user", content: "run the tool" }],
    } as ConversationMessageCreateBody);
    const aborted = {
      id: "provider-aborted",
      role: "assistant",
      content: [
        { type: "toolCall", id: "tool-esc", name: "Bash", arguments: {} },
      ],
      api: "openai-completions",
      provider: "openai",
      model: "test-model",
      usage: emptyLocalUsage(),
      stopReason: "aborted",
      timestamp: Date.now(),
    } satisfies LocalAssistantMessage;
    store.appendStreamChunk(
      "default",
      agentId,
      markLocalStateChunkOnly(
        attachLocalMessage({ message_type: "local_message" }, aborted),
      ) as unknown as LettaStreamingResponse,
    );
    store.appendStreamChunk("default", agentId, {
      message_type: "stop_reason",
      stop_reason: "cancelled",
    } as LettaStreamingResponse);
    expect(store.settleInterruptedToolCalls("default", { agentId })).toBe(1);
    for (const turn of ["turn-1", "turn-2"]) {
      appendTurn(store, agentId, turn);
      const ids = store
        .listLocalMessages("default", agentId)
        .map((message) =>
          message.role === "toolResult" ? message.toolCallId : message.role,
        );
      expect(ids.indexOf("tool-esc")).toBe(4);
    }
  });

  test("approves and settles tail tool calls past the resident floor", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-approval";
    const store = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 3,
    });
    for (let turn = 0; turn < 4; turn += 1) {
      appendTurn(store, agentId, `turn-${turn}`);
    }

    store.appendStreamChunk("default", agentId, {
      message_type: "approval_request_message",
      tool_call: {
        tool_call_id: "tool-call-evicted-history",
        name: "Bash",
        arguments: "{}",
      },
    } as LettaStreamingResponse);
    store.appendStreamChunk("default", agentId, {
      message_type: "stop_reason",
      stop_reason: "requires_approval",
    });

    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [
        {
          type: "approval",
          approvals: [
            {
              type: "tool",
              tool_call_id: "tool-call-evicted-history",
              tool_return: "approved-output",
            },
          ],
        },
      ],
    } as unknown as ConversationMessageCreateBody);
    const afterApproval = store.listLocalMessages("default", agentId);
    const approvalResult = afterApproval.find(
      (message) =>
        message.role === "toolResult" &&
        message.toolCallId === "tool-call-evicted-history",
    );
    expect(approvalResult).toBeDefined();
    expect(JSON.stringify(approvalResult)).toContain("approved-output");

    store.appendStreamChunk("default", agentId, {
      message_type: "approval_request_message",
      tool_call: {
        tool_call_id: "tool-call-interrupted",
        name: "Bash",
        arguments: "{}",
      },
    } as LettaStreamingResponse);
    store.appendStreamChunk("default", agentId, {
      message_type: "stop_reason",
      stop_reason: "requires_approval",
    });
    const settled = store.settleInterruptedToolCalls("default", {
      agentId,
      reason: "turn did not complete",
    });
    expect(settled).toBe(1);
    const afterSettle = store.listLocalMessages("default", agentId);
    const settledResult = afterSettle.find(
      (message) =>
        message.role === "toolResult" &&
        message.toolCallId === "tool-call-interrupted",
    );
    expect(settledResult).toBeDefined();
    expect(JSON.stringify(settledResult)).toContain("turn did not complete");

    const reloaded = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 3,
    });
    expect(reloaded.listLocalMessages("default", agentId)).toHaveLength(
      afterSettle.length,
    );
  });

  test("conversation record updates never rewrite a partial transcript", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-update";
    const store = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 2,
    });
    const conversation = store.createConversation({ agent_id: agentId });
    for (let turn = 0; turn < 4; turn += 1) {
      appendTurn(store, agentId, `turn-${turn}`, conversation.id);
    }

    store.updateConversation(conversation.id, { summary: "updated" } as never);

    const messagesPath = conversationMessagesPath(
      storageDir,
      `conversation:${conversation.id}`,
    );
    const onDisk = await readFile(messagesPath, "utf8");
    for (let turn = 0; turn < 4; turn += 1) {
      expect(onDisk).toContain(`turn-${turn}`);
      expect(onDisk).toContain(`reply: turn-${turn}`);
    }
    expect(store.listLocalMessages(conversation.id, agentId)).toHaveLength(8);
  });

  test("forks of long conversations stay complete after the rewrite", async () => {
    const storageDir = await createStorageDirectory();
    const agentId = "agent-local-residency-fork";
    const store = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 3,
    });
    const source = store.createConversation({
      agent_id: agentId,
      context_window_limit: 61_000,
    });
    for (let turn = 0; turn < 4; turn += 1) {
      appendTurn(store, agentId, `turn-${turn}`, source.id);
    }

    const forked = store.forkConversation(source.id);
    expect(store.listLocalMessages(forked.id, agentId)).toHaveLength(8);

    appendTurn(store, agentId, "after-fork", forked.id);
    expect(store.listLocalMessages(forked.id, agentId)).toHaveLength(10);

    const reloaded = new LocalStore(agentId, {
      storageDir,
      residentMessageTailLimit: 3,
    });
    expect(reloaded.retrieveConversation(forked.id)).toMatchObject({
      context_window_limit: 61_000,
    });
    expect(reloaded.listLocalMessages(forked.id, agentId)).toHaveLength(10);
  });
});
