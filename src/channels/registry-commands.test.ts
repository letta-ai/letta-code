import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __testOverrideLoadChannelAccounts,
  clearChannelAccountStores,
} from "./accounts";
import {
  type ChannelSlashCommandHandlers,
  tryHandleChannelSlashCommand,
} from "./commands";
import { createChannelCommandRouter } from "./registry-commands";
import type { ChannelRegistryEvent } from "./registry-events";
import {
  __testOverrideLoadRoutes,
  __testOverrideSaveRoutes,
  addRoute,
  clearAllRoutes,
  getRoute,
} from "./routing";
import type {
  ChannelAccount,
  ChannelAdapter,
  ChannelRoute,
  InboundChannelMessage,
} from "./types";

const account: ChannelAccount = {
  channel: "custom-chat",
  accountId: "default",
  enabled: true,
  dmPolicy: "open",
  allowedUsers: [],
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  config: {},
};

function createDirectRoute(
  chatId: string,
  overrides: Partial<ChannelRoute> = {},
): ChannelRoute {
  return {
    accountId: "default",
    chatId,
    chatType: "direct",
    threadId: null,
    agentId: "agent-1",
    conversationId: "conv-old",
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function directMessage(
  channel: string,
  text: string,
  overrides: Partial<InboundChannelMessage> = {},
): InboundChannelMessage {
  return {
    channel,
    accountId: "default",
    chatId: "chat-1",
    senderId: "user-1",
    senderName: "Ivan",
    text,
    timestamp: 1_700_000_000_000,
    messageId: "msg-1",
    threadId: null,
    chatType: "direct",
    ...overrides,
  };
}

describe("channel /new", () => {
  let created: Array<{ agentId: string; summary: string | undefined }>;
  let events: ChannelRegistryEvent[];

  beforeEach(() => {
    clearAllRoutes();
    clearChannelAccountStores();
    __testOverrideLoadRoutes(() => null);
    __testOverrideSaveRoutes(() => {});
    __testOverrideLoadChannelAccounts(() => [account]);
    created = [];
    events = [];
  });

  afterEach(() => {
    clearAllRoutes();
    clearChannelAccountStores();
    __testOverrideLoadRoutes(null);
    __testOverrideSaveRoutes(null);
    __testOverrideLoadChannelAccounts(null);
  });

  function createRouter() {
    return createChannelCommandRouter({
      routes: {
        createConversationForAgent: async (
          agentId: string,
          summary?: string,
        ) => {
          created.push({ agentId, summary });
          return "conv-new";
        },
      } as never,
      emitEvent: (event) => events.push(event),
      getRoute: () => null,
      getCancelHandler: () => null,
      getReflectionHandler: () => null,
      getReloadHandler: () => null,
      getModelHandler: () => null,
    });
  }

  test("creates a new conversation for the same agent in a direct chat", async () => {
    addRoute("custom-chat", createDirectRoute("chat-1"));

    const result = await createRouter().handleNewConversationSlashCommand(
      directMessage("custom-chat", "/new"),
    );

    expect(result.handled).toBe(true);
    expect(result.text).toContain("Conversation: conv-new");
    expect(created).toEqual([{ agentId: "agent-1", summary: "DM with Ivan" }]);
    expect(events).toEqual([
      {
        type: "channel_conversation_created",
        channelId: "custom-chat",
        accountId: "default",
        agentId: "agent-1",
        conversationId: "conv-new",
      },
    ]);
    expect(
      getRoute("custom-chat", "chat-1", "default", null)?.conversationId,
    ).toBe("conv-new");
  });

  test("refuses group chats until thread support lands", async () => {
    const result = await createRouter().handleNewConversationSlashCommand(
      directMessage("custom-chat", "/new", { chatType: "channel" }),
    );

    expect(result.handled).toBe(true);
    expect(result.text).toContain(
      "can only start a new conversation in a direct chat",
    );
    expect(created).toEqual([]);
    expect(events).toEqual([]);
  });

  test("reports a missing agent instead of creating a conversation", async () => {
    __testOverrideLoadChannelAccounts(() => []);

    const result = await createRouter().handleNewConversationSlashCommand(
      directMessage("custom-chat", "/new"),
    );

    expect(result.text).toContain("because no agent is configured");
    expect(created).toEqual([]);
  });

  test("keeps Slack thread behavior", async () => {
    addRoute(
      "slack",
      createDirectRoute("C123", {
        chatType: "channel",
        threadId: "1700000000.000001",
      }),
    );

    const result = await createRouter().handleNewConversationSlashCommand(
      directMessage("slack", "/new", {
        chatId: "C123",
        chatType: "channel",
        threadId: "1700000000.000001",
      }),
    );

    expect(result.handled).toBe(true);
    expect(events[0]?.type).toBe("channel_conversation_created");
    expect(
      getRoute("slack", "C123", "default", "1700000000.000001")?.conversationId,
    ).toBe("conv-new");
  });

  test("falls back to the account's configured agent when no route exists", async () => {
    const slackAccount: ChannelAccount = {
      channel: "slack",
      accountId: "default",
      enabled: true,
      dmPolicy: "open",
      allowedUsers: [],
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      mode: "socket",
      botToken: "bot-token",
      appToken: "app-token",
      agentId: "agent-from-config",
      defaultPermissionMode: "unrestricted",
    };
    __testOverrideLoadChannelAccounts(() => [slackAccount]);

    const result = await createRouter().handleNewConversationSlashCommand(
      directMessage("slack", "/new"),
    );

    expect(result.handled).toBe(true);
    expect(created).toEqual([
      { agentId: "agent-from-config", summary: "DM with Ivan" },
    ]);
    expect(events[0]).toMatchObject({
      type: "channel_conversation_created",
      channelId: "slack",
      agentId: "agent-from-config",
      conversationId: "conv-new",
      defaultPermissionMode: "unrestricted",
    });
    expect(getRoute("slack", "chat-1", "default", null)?.conversationId).toBe(
      "conv-new",
    );
  });

  test("non-Slack slash commands reach the handler", async () => {
    let calls = 0;
    const handlers: ChannelSlashCommandHandlers = {
      newConversation: async () => {
        calls += 1;
        return { handled: true, text: "created" };
      },
    };
    const replies: string[] = [];
    const adapter = {
      isRunning: () => true,
      sendDirectReply: async (_chatId: string, text: string) => {
        replies.push(text);
      },
    } as unknown as ChannelAdapter;

    const handled = await tryHandleChannelSlashCommand(
      adapter,
      directMessage("custom-chat", "/new"),
      { handlers },
    );

    expect(handled).toBe(true);
    expect(calls).toBe(1);
    expect(replies).toEqual(["created"]);
  });

  test("Slack still requires a mention for /new", async () => {
    let calls = 0;
    const handlers: ChannelSlashCommandHandlers = {
      newConversation: async () => {
        calls += 1;
        return { handled: true, text: "created" };
      },
    };
    const replies: string[] = [];
    const adapter = {
      isRunning: () => true,
      sendDirectReply: async (_chatId: string, text: string) => {
        replies.push(text);
      },
    } as unknown as ChannelAdapter;

    const handled = await tryHandleChannelSlashCommand(
      adapter,
      directMessage("slack", "/new"),
      { handlers },
    );

    expect(handled).toBe(true);
    expect(calls).toBe(0);
    expect(replies[0]).toContain("new");
  });
});
