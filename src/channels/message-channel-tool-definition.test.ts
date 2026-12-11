import { afterEach, describe, expect, test } from "bun:test";
import {
  __testOverrideLoadChannelAccounts,
  clearChannelAccountStores,
} from "./accounts";
import { buildGatewayMessageChannelTool } from "./message-channel-gateway-tool";
import {
  buildMessageChannelExternalToolDefinition,
  type MessageChannelToolChannel,
} from "./message-channel-tool-definition";
import { ChannelRegistry, getChannelRegistry } from "./registry";
import type { ChannelAdapter } from "./types";

afterEach(async () => {
  const registry = getChannelRegistry();
  if (registry) {
    await registry.stopAll();
  }
  __testOverrideLoadChannelAccounts(null);
  clearChannelAccountStores();
});

function createRunningSlackAdapter(accountId: string): ChannelAdapter {
  return {
    id: `slack:${accountId}`,
    channelId: "slack",
    accountId,
    name: "Slack",
    start: async () => {},
    stop: async () => {},
    isRunning: () => true,
    sendMessage: async () => ({ messageId: "msg-1" }),
    sendDirectReply: async () => {},
  };
}

describe("MessageChannel tool definition cache stability", () => {
  test("buildMessageChannelExternalToolDefinition is byte-identical for scoped true vs false", () => {
    const channels: MessageChannelToolChannel[] = [
      {
        channelId: "slack",
        displayName: "Slack",
        accountId: "acct-slack",
        messageActions: {
          describeMessageTool: () => ({
            actions: ["send", "react", "upload-file", "download-file"],
          }),
        },
      },
      {
        channelId: "telegram",
        displayName: "Telegram",
        accountId: "acct-telegram",
        messageActions: {
          describeMessageTool: () => ({
            actions: ["send", "react", "upload-file"],
          }),
        },
      },
    ];

    const scoped = buildMessageChannelExternalToolDefinition({
      channels,
      scoped: true,
      allowProactiveTargets: true,
    });
    const unscoped = buildMessageChannelExternalToolDefinition({
      channels,
      scoped: false,
      allowProactiveTargets: true,
    });

    expect(unscoped.description).toBe(scoped.description);
    expect(JSON.stringify(unscoped.parameters)).toBe(
      JSON.stringify(scoped.parameters),
    );
    expect(unscoped).toEqual(scoped);
  });

  test("buildGatewayMessageChannelTool is byte-identical across a routed Slack parent and an unscoped proactive Slack fork", async () => {
    __testOverrideLoadChannelAccounts((channelId) =>
      channelId === "slack"
        ? [
            {
              channel: "slack",
              accountId: "acct-slack",
              enabled: true,
              mode: "socket",
              botToken: "xoxb-test-token",
              appToken: "xapp-test-token",
              agentId: "agent-1",
              defaultPermissionMode: "unrestricted",
              dmPolicy: "pairing",
              allowedUsers: [],
              createdAt: "2026-06-17T00:00:00.000Z",
              updatedAt: "2026-06-17T00:00:00.000Z",
            },
          ]
        : [],
    );

    const registry = new ChannelRegistry();
    registry.registerAdapter(createRunningSlackAdapter("acct-slack"));

    const routedParent = await buildGatewayMessageChannelTool(
      [
        {
          channel: "slack",
          accountId: "acct-slack",
          chatId: "C123",
          chatType: "channel",
          threadId: "1712790000.000050",
          messageId: "1712800000.000200",
          agentId: "agent-1",
          conversationId: "conv-parent",
        },
      ],
      {
        agent_id: "agent-1",
        conversation_id: "conv-parent",
      },
    );
    const unscopedFork = await buildGatewayMessageChannelTool([], {
      agent_id: "agent-1",
      conversation_id: "conv-child",
    });

    expect(routedParent).not.toBeNull();
    expect(unscopedFork).not.toBeNull();
    expect(unscopedFork?.description).toBe(routedParent?.description);
    expect(JSON.stringify(unscopedFork?.parameters)).toBe(
      JSON.stringify(routedParent?.parameters),
    );
    expect(unscopedFork).toEqual(routedParent);
  });
});
