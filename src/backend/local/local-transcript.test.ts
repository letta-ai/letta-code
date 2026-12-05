import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { ConversationMessageCreateBody } from "@/backend";
import type { LocalMessage } from "@/backend/local/local-message";
import { LocalStore } from "@/backend/local/local-store";
import {
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
  readJsonlFile,
  readLocalTranscriptTailWindow,
} from "@/backend/local/local-transcript";

const temporaryDirectories: string[] = [];

async function createStorageDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "local-transcript-"));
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

function userMessage(id: string, text: string): LocalMessage {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 0,
  } as LocalMessage;
}

describe("readJsonlFile", () => {
  test("parses rows across chunks without splitting multibyte characters", async () => {
    const storageDir = await createStorageDirectory();
    const path = join(storageDir, "messages.jsonl");
    const chunkSize = 64 * 1024;
    const jsonPrefix = '{"text":"';
    const text = `${"x".repeat(chunkSize - 2 - Buffer.byteLength(jsonPrefix))}😀`;
    await writeFile(
      path,
      `${JSON.stringify({ text })}\n${JSON.stringify({ text: "next" })}\n`,
    );

    expect(readJsonlFile<{ text: string }>(path)).toEqual([
      { text },
      { text: "next" },
    ]);
  });
});

describe("readLocalTranscriptTailWindow", () => {
  test("bounds a stale active list by resident messages and bytes", async () => {
    const storageDir = await createStorageDirectory();
    const messagesPath = join(storageDir, "messages.jsonl");
    const messageCount = 5_000;
    const activeMessageIds = Array.from(
      { length: messageCount },
      (_, index) => `msg-${index}`,
    );
    const lines = activeMessageIds.map((messageId, index) =>
      JSON.stringify({
        type: "message",
        id: `ent-${index}`,
        parentId: index > 0 ? `ent-${index - 1}` : null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: userMessage(messageId, "x".repeat(4_000)),
      }),
    );
    await writeFile(messagesPath, `${lines.join("\n")}\n`);

    const result = readLocalTranscriptTailWindow(
      messagesPath,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      activeMessageIds,
      100,
      storageDir,
      storageDir,
    );

    expect(result.bytesRead).toBeLessThanOrEqual(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(messageCount);
    expect(result.liveInContextIds).toEqual(
      result.messages.map((message) => message.id),
    );
    expect(activeMessageIds.slice(-result.messages.length)).toEqual(
      result.liveInContextIds,
    );
    expect(result.reachedStart).toBe(false);
  });
});

describe("in-context tail window and unread head validation", () => {
  const agentId = "agent-head-validation";

  function appendTurn(store: LocalStore, text: string): void {
    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [{ role: "user", content: text }],
    } as ConversationMessageCreateBody);
    store.appendStreamChunk("default", agentId, {
      message_type: "assistant_message",
      content: [{ type: "text", text: `reply: ${text}` }],
    } as LettaStreamingResponse);
    store.appendStreamChunk("default", agentId, {
      message_type: "stop_reason",
      stop_reason: "end_turn",
    });
  }

  function conversationPath(storageDir: string, file: string): string {
    const key = Buffer.from(`default:${agentId}`).toString("base64url");
    return join(storageDir, "conversations", key, file);
  }

  async function seedTranscript(
    options: { compactKeep?: number; clearInContext?: boolean } = {},
  ): Promise<string> {
    const storageDir = await createStorageDirectory();
    const store = freshStore(storageDir);
    for (let turn = 0; turn < 40; turn += 1) {
      appendTurn(store, `turn-${turn}-${"y".repeat(2000)}`);
    }
    if (options.compactKeep !== undefined) {
      const messages = store.listLocalMessages("default", agentId);
      store.compactConversationAll({
        conversationId: "default",
        agentId,
        summary: "summary",
        packedSummary: "packed summary",
        remainingMessages: messages.slice(-options.compactKeep),
      });
    }
    if (options.clearInContext) {
      const recordPath = conversationPath(storageDir, "conversation.json");
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      record.in_context_message_ids = [];
      await writeFile(recordPath, JSON.stringify(record));
    }
    return storageDir;
  }

  function freshStore(storageDir: string): LocalStore {
    return new LocalStore(agentId, { storageDir, residentMessageTailLimit: 4 });
  }

  function sendUserMessage(store: LocalStore, text: string): void {
    store.appendTurnInput("default", {
      agent_id: agentId,
      messages: [{ role: "user", content: text }],
    } as ConversationMessageCreateBody);
  }

  async function corruptFirstLine(messagesPath: string): Promise<string> {
    const original = await readFile(messagesPath, "utf8");
    const corrupted = `{corrupt\n${original.slice(original.indexOf("\n") + 1)}`;
    await writeFile(messagesPath, corrupted);
    return corrupted;
  }

  test("rejects a corrupt line straddling the tail-window boundary", async () => {
    const storageDir = await seedTranscript({ compactKeep: 2 });
    const messagesPath = conversationPath(storageDir, "messages.jsonl");
    const original = await readFile(messagesPath, "utf8");
    const boundary = Buffer.byteLength(original) - 64 * 1024;
    const lineStart = original.lastIndexOf("\n", boundary - 1) + 1;
    const corrupted = `${original.slice(0, lineStart)}X${original.slice(lineStart + 1)}`;
    await writeFile(messagesPath, corrupted);

    const store = freshStore(storageDir);
    expect(() => sendUserMessage(store, "after corruption")).toThrow();
    expect(() => sendUserMessage(store, "retry")).toThrow();
    expect(await readFile(messagesPath, "utf8")).toBe(corrupted);
  });

  test("keeps the head check pending after failed validation", async () => {
    const storageDir = await seedTranscript({ clearInContext: true });
    const messagesPath = conversationPath(storageDir, "messages.jsonl");
    const corrupted = await corruptFirstLine(messagesPath);

    const store = freshStore(storageDir);
    expect(() => sendUserMessage(store, "first")).toThrow();
    expect(store.listLocalMessages("default", agentId)).toHaveLength(4);
    expect(() => sendUserMessage(store, "retry")).toThrow();
    expect(await readFile(messagesPath, "utf8")).toBe(corrupted);
  });

  test("compaction validates the head before rewriting the conversation record", async () => {
    const storageDir = await seedTranscript({ compactKeep: 2 });
    const messagesPath = conversationPath(storageDir, "messages.jsonl");
    const recordPath = conversationPath(storageDir, "conversation.json");
    await corruptFirstLine(messagesPath);
    const record = await readFile(recordPath, "utf8");

    const reopened = freshStore(storageDir);
    reopened.settleInterruptedToolCalls("default", { agentId });
    const current = reopened.listLocalMessages("default", agentId);
    expect(() =>
      reopened.compactConversationAll({
        conversationId: "default",
        agentId,
        summary: "summary 2",
        packedSummary: "packed summary 2",
        remainingMessages: current.slice(-1),
      }),
    ).toThrow();
    expect(await readFile(recordPath, "utf8")).toBe(record);
  });

  test("compaction drops replaced messages from the window and snapshot index", async () => {
    const storageDir = await seedTranscript();
    const store = freshStore(storageDir);
    const messages = store.listLocalMessages("default", agentId);
    store.settleInterruptedToolCalls("default", { agentId });
    expect(inspectResidency(store).persistedSnapshots).toBe(80);
    store.compactConversationAll({
      conversationId: "default",
      agentId,
      summary: "summary",
      packedSummary: "packed summary",
      remainingMessages: messages.slice(-6),
    });
    expect(inspectResidency(store)).toEqual({
      residentMessages: 7,
      persistedSnapshots: 7,
    });
  });

  test("drops an in-context id a killed stream left without a row", async () => {
    const storageDir = await seedTranscript({ compactKeep: 2 });
    const recordPath = conversationPath(storageDir, "conversation.json");
    const killed = freshStore(storageDir);
    sendUserMessage(killed, "question");
    killed.appendStreamChunk("default", agentId, {
      message_type: "assistant_message",
      content: [{ type: "text", text: "partial answ" }],
    } as LettaStreamingResponse);
    const danglingId = JSON.parse(
      await readFile(recordPath, "utf8"),
    ).in_context_message_ids.at(-1);

    const restarted = freshStore(storageDir);
    sendUserMessage(restarted, "after restart");
    const inContext = JSON.parse(await readFile(recordPath, "utf8"))
      .in_context_message_ids as string[];
    expect(inContext).toHaveLength(5);
    expect(inContext).not.toContain(danglingId);
    await writeFile(conversationPath(storageDir, "messages.jsonl"), "{gone\n");
    expect(restarted.listLocalMessages("default", agentId)).toHaveLength(5);
  });
});

type ResidencyInternals = {
  localMessagesByConversationKey: Map<string, unknown[]>;
  persistedMessageByMessageIdByConversationKey: Map<
    string,
    Map<string, unknown>
  >;
};

function inspectResidency(store: LocalStore) {
  const internals = store as unknown as ResidencyInternals;
  const key = "default:agent-head-validation";
  return {
    residentMessages:
      internals.localMessagesByConversationKey.get(key)?.length ?? 0,
    persistedSnapshots:
      internals.persistedMessageByMessageIdByConversationKey.get(key)?.size ??
      0,
  };
}
