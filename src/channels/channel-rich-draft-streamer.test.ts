import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearChannelAccountStores,
  upsertChannelAccount,
} from "@/channels/accounts";
import { __testOverrideChannelsRoot } from "@/channels/config";
import { ChannelRegistry, getChannelRegistry } from "@/channels/registry";
import type { ChannelAdapter, ChannelTurnSource } from "@/channels/types";
import {
  createChannelRichDraftStreamer,
  extractChannelSendRichDraftIntent,
} from "./channel-rich-draft-streamer";

let channelRoot: string | null = null;

function telegramSource(
  overrides: Partial<ChannelTurnSource> = {},
): ChannelTurnSource {
  return {
    channel: "telegram",
    accountId: "acct-telegram",
    chatId: "chat-12345",
    chatType: "direct",
    messageId: "14280",
    threadId: null,
    agentId: "agent-1",
    conversationId: "default",
    ...overrides,
  };
}

function upsertTelegramAccount(
  richDraftStreaming: boolean,
  richPrivateChatDefault = true,
): void {
  upsertChannelAccount("telegram", {
    channel: "telegram",
    accountId: "acct-telegram",
    displayName: "Telegram test",
    enabled: true,
    token: "test-token",
    dmPolicy: "pairing",
    allowedUsers: [],
    binding: {
      agentId: null,
      conversationId: null,
    },
    groupMode: "open",
    transcribeVoice: false,
    richPrivateChatDefault,
    richDraftStreaming,
    createdAt: "2026-06-11T00:00:00.000Z",
    updatedAt: "2026-06-11T00:00:00.000Z",
  });
}

function registerTelegramAdapter(sendRichMessageDraft = mock(async () => {})) {
  const registry = new ChannelRegistry();
  const adapter: ChannelAdapter = {
    id: "telegram:acct-telegram",
    channelId: "telegram",
    accountId: "acct-telegram",
    name: "Telegram",
    start: async () => {},
    stop: async () => {},
    isRunning: () => true,
    sendMessage: async () => ({ messageId: "final" }),
    sendRichMessageDraft,
    sendDirectReply: async () => {},
  };
  registry.registerAdapter(adapter);
  return { adapter, sendRichMessageDraft };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

describe("Telegram rich draft streamer", () => {
  beforeEach(() => {
    channelRoot = mkdtempSync(join(tmpdir(), "letta-telegram-rich-draft-"));
    __testOverrideChannelsRoot(channelRoot);
    clearChannelAccountStores();
  });

  afterEach(async () => {
    const registry = getChannelRegistry();
    if (registry) {
      await registry.stopAll();
    }
    clearChannelAccountStores();
    __testOverrideChannelsRoot(null);
    if (channelRoot) {
      rmSync(channelRoot, { recursive: true, force: true });
      channelRoot = null;
    }
  });

  test("cancels pending trailing drafts once the tool call returns", async () => {
    upsertTelegramAccount(true);
    const { sendRichMessageDraft } = registerTelegramAdapter();

    const streamer = createChannelRichDraftStreamer({
      batchId: "batch-1",
      sources: [telegramSource()],
      debounceMs: 30,
    });

    streamer?.handleChunk({
      message_type: "approval_request_message",
      tool_calls: [
        {
          tool_call_id: "call-1",
          name: "MessageChannel",
          arguments:
            '{"action":"send-rich","channel":"telegram","chat_id":"telegram:chat-12345","accountId":"acct-telegram","message":"# First',
        },
      ],
    } as never);
    await Promise.resolve();
    expect(sendRichMessageDraft).toHaveBeenCalledTimes(1);

    streamer?.handleChunk({
      message_type: "approval_request_message",
      tool_calls: [
        {
          tool_call_id: "call-1",
          arguments: " trailing",
        },
      ],
    } as never);

    streamer?.handleChunk({
      message_type: "tool_return_message",
      tool_call_id: "call-1",
    } as never);

    await sleep(45);
    expect(sendRichMessageDraft).toHaveBeenCalledTimes(1);
  });

  test("ignores late fragments after a tool call returns while a draft is in flight", async () => {
    upsertTelegramAccount(true);
    const deferred = createDeferred();
    const sendRichMessageDraft = mock(async () => {
      await deferred.promise;
    });
    registerTelegramAdapter(sendRichMessageDraft);

    const streamer = createChannelRichDraftStreamer({
      batchId: "batch-1",
      sources: [telegramSource()],
      debounceMs: 0,
    });

    streamer?.handleChunk({
      message_type: "approval_request_message",
      tool_calls: [
        {
          tool_call_id: "call-1",
          name: "MessageChannel",
          arguments:
            '{"action":"send-rich","channel":"telegram","chat_id":"telegram:chat-12345","accountId":"acct-telegram","message":"# In flight',
        },
      ],
    } as never);
    await Promise.resolve();
    expect(sendRichMessageDraft).toHaveBeenCalledTimes(1);

    streamer?.handleChunk({
      message_type: "tool_return_message",
      tool_call_id: "call-1",
    } as never);
    streamer?.handleChunk({
      message_type: "approval_request_message",
      tool_calls: [
        {
          tool_call_id: "call-1",
          arguments: " stale",
        },
      ],
    } as never);

    deferred.resolve();
    await streamer?.flushPending();
    expect(sendRichMessageDraft).toHaveBeenCalledTimes(1);
  });

  test("refuses drafts whose target route does not match the inbound source", async () => {
    upsertTelegramAccount(true);
    const { sendRichMessageDraft } = registerTelegramAdapter();
    const streamer = createChannelRichDraftStreamer({
      batchId: "batch-1",
      sources: [telegramSource()],
      debounceMs: 0,
    });

    streamer?.handleChunk({
      message_type: "approval_request_message",
      tool_calls: [
        {
          tool_call_id: "call-1",
          name: "MessageChannel",
          arguments:
            '{"action":"send-rich","channel":"telegram","chat_id":"999","message":"# Wrong chat',
        },
      ],
    } as never);
    await streamer?.flushPending();

    expect(sendRichMessageDraft).not.toHaveBeenCalled();
  });

  test("extracts partial JSON strings with real newlines", () => {
    const intent = extractChannelSendRichDraftIntent(
      '{"action":"send-rich","channel":"telegram","chat_id":"chat-12345","message":"# Title\\n\\n- item',
      telegramSource() as ChannelTurnSource & {
        channel: "telegram";
        accountId: string;
      },
    );

    expect(intent?.message).toBe("# Title\n\n- item");
  });
});
