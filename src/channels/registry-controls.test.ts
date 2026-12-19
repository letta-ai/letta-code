import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __testOverrideLoadChannelAccounts,
  clearChannelAccountStores,
} from "@/channels/accounts";
import {
  __testOverrideLoadPendingControlRequestStore,
  __testOverrideSavePendingControlRequestStore,
  clearPendingControlRequestStore,
} from "@/channels/pending-control-requests";
import { ChannelRegistry, getChannelRegistry } from "@/channels/registry";
import {
  __testOverrideLoadRoutes,
  __testOverrideSaveRoutes,
  addRoute,
  getRouteForInboundMessage,
} from "@/channels/routing";
import type {
  ChannelAdapter,
  ChannelControlRequestEvent,
  InboundChannelMessage,
} from "@/channels/types";

beforeEach(() => {
  __testOverrideLoadRoutes(() => null);
  __testOverrideSaveRoutes(() => {});
  __testOverrideLoadPendingControlRequestStore(null);
  __testOverrideSavePendingControlRequestStore(null);
  clearPendingControlRequestStore();
});

afterEach(() => {
  __testOverrideLoadChannelAccounts(null);
  clearChannelAccountStores();
  __testOverrideLoadPendingControlRequestStore(null);
  __testOverrideSavePendingControlRequestStore(null);
  clearPendingControlRequestStore();
});

describe("pending channel control requests", () => {
  afterEach(async () => {
    const registry = getChannelRegistry();
    if (registry) {
      await registry.stopAll();
    }
  });

  function createAdapter(
    replies: Array<{ chatId: string; text: string; replyToMessageId?: string }>,
  ): ChannelAdapter {
    return {
      id: "slack:acct-slack",
      channelId: "slack",
      accountId: "acct-slack",
      name: "Slack",
      start: async () => {},
      stop: async () => {},
      isRunning: () => true,
      sendMessage: async () => ({ messageId: "msg-1" }),
      sendDirectReply: async (chatId, text, options) => {
        replies.push({
          chatId,
          text,
          replyToMessageId: options?.replyToMessageId,
        });
      },
      handleControlRequestEvent: async () => {},
      onMessage: undefined,
    };
  }

  function createInboundMessage(
    text: string,
    overrides: Partial<InboundChannelMessage> = {},
  ): InboundChannelMessage {
    return {
      channel: "slack",
      accountId: "acct-slack",
      chatId: "C123",
      senderId: "U123",
      senderName: "Charles",
      text,
      timestamp: Date.now(),
      messageId: "1712800000.000200",
      threadId: "1712790000.000050",
      chatType: "channel",
      ...overrides,
    };
  }

  test("unrouted Slack thread replies do not dispatch assistant status", async () => {
    __testOverrideLoadChannelAccounts(() => [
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
    ]);
    const registry = new ChannelRegistry();
    const delivered: unknown[] = [];
    const lifecycleEvents: unknown[] = [];
    const adapter = createAdapter([]);
    adapter.handleTurnLifecycleEvent = async (event) => {
      lifecycleEvents.push(event);
    };
    registry.registerAdapter(adapter);
    registry.setMessageHandler((delivery) => delivered.push(delivery));
    registry.setReady();

    await adapter.onMessage?.(
      createInboundMessage("unrelated thread", {
        messageId: "1712800000.999999",
        threadId: "1712790000.999999",
      }),
    );

    expect(lifecycleEvents).toEqual([]);
    expect(delivered).toEqual([]);
  });

  function createPendingControlRequestEvent(
    overrides: Partial<ChannelControlRequestEvent> = {},
  ): ChannelControlRequestEvent {
    return {
      requestId: "req-ask-1",
      kind: "ask_user_question",
      source: {
        channel: "slack",
        senderId: "U123",
        accountId: "acct-slack",
        chatId: "C123",
        chatType: "channel",
        messageId: "1712800000.000100",
        threadId: "1712790000.000050",
        agentId: "agent-1",
        conversationId: "conv-1",
      },
      toolName: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which approach should we use?",
            header: "Approach",
            options: [
              {
                label: "Fast path",
                description: "Ship the smallest safe patch",
              },
              {
                label: "Deep refactor",
                description: "Restructure the code more thoroughly",
              },
            ],
            multiSelect: false,
          },
        ],
      },
      ...overrides,
    };
  }

  test("a missing account prevents /pause from disabling a route", async () => {
    __testOverrideLoadChannelAccounts(() => []);
    const registry = new ChannelRegistry();
    const adapter = createAdapter([]);
    registry.registerAdapter(adapter);
    const msg = createInboundMessage("/pause");
    addRoute("slack", {
      ...createPendingControlRequestEvent().source,
      enabled: true,
      createdAt: new Date().toISOString(),
    });
    await adapter.onMessage?.(msg);
    expect(getRouteForInboundMessage(msg, msg.accountId)?.enabled).toBe(true);
  });

  test("text replies cannot resolve a request without an initiating sender", async () => {
    const registry = new ChannelRegistry();
    const adapter = createAdapter([]);
    registry.registerAdapter(adapter);
    registry.setApprovalResponseHandler(async () => true);
    const event = createPendingControlRequestEvent();
    await registry.registerPendingControlRequest({
      ...event,
      source: { ...event.source, senderId: undefined },
    });
    await adapter.onMessage?.(createInboundMessage("2"));
    expect(registry.hasPendingControlRequest(event.requestId)).toBe(true);
  });

  test("text control replies from other senders never resolve the prompt", async () => {
    __testOverrideLoadChannelAccounts(() => []);
    const registry = new ChannelRegistry();
    const replies: Array<{ chatId: string; text: string }> = [];
    const adapter = createAdapter(replies);
    registry.registerAdapter(adapter);

    const deliveries: unknown[] = [];
    registry.setMessageHandler((delivery) => {
      deliveries.push(delivery);
    });
    const approvalResponses: unknown[] = [];
    registry.setApprovalResponseHandler(async (params) => {
      approvalResponses.push(params);
      return true;
    });

    const baseEvent = createPendingControlRequestEvent();
    await registry.registerPendingControlRequest({
      ...baseEvent,
      source: { ...baseEvent.source, senderId: "U123" },
    });

    await adapter.onMessage?.(createInboundMessage("2", { senderId: "U999" }));
    expect(approvalResponses).toHaveLength(0);
    expect(deliveries).toHaveLength(0);

    await adapter.onMessage?.(createInboundMessage("2"));
    expect(approvalResponses).toHaveLength(1);
    __testOverrideLoadChannelAccounts(null);
  });

  test("native approval controls resolve the exact request and enforce the initiating sender", async () => {
    const registry = new ChannelRegistry();
    const adapter = createAdapter([]);
    registry.registerAdapter(adapter);
    const approvalResponses: unknown[] = [];
    registry.setApprovalResponseHandler(async (params) => {
      approvalResponses.push(params);
      return true;
    });
    const baseEvent = createPendingControlRequestEvent();
    await registry.registerPendingControlRequest({
      ...baseEvent,
      kind: "generic_tool_approval",
      source: { ...baseEvent.source, senderId: "U123" },
      toolName: "Bash",
      input: { command: "bun test" },
    });

    const baseInput = {
      requestId: baseEvent.requestId,
      channel: "slack",
      accountId: "acct-slack",
      chatId: "C123",
      threadId: "1712790000.000050",
      response: {
        request_id: baseEvent.requestId,
        decision: { behavior: "allow" as const },
      },
    };
    expect(
      await adapter.onControlResponse?.({
        ...baseInput,
        senderId: "U999",
      }),
    ).toBe("forbidden");
    expect(approvalResponses).toHaveLength(0);
    expect(registry.hasPendingControlRequest(baseEvent.requestId)).toBe(true);

    expect(
      await adapter.onControlResponse?.({
        ...baseInput,
        senderId: "U123",
      }),
    ).toBe("handled");
    expect(approvalResponses).toEqual([
      {
        runtime: {
          agent_id: "agent-1",
          conversation_id: "conv-1",
        },
        response: baseInput.response,
      },
    ]);
    expect(registry.hasPendingControlRequest(baseEvent.requestId)).toBe(false);
  });

  test("Slack thread text stays queued steering input while a native approval is pending", async () => {
    __testOverrideLoadChannelAccounts(() => [
      {
        channel: "slack",
        accountId: "acct-slack",
        enabled: true,
        mode: "socket",
        botToken: "xoxb-test-token",
        appToken: "xapp-test-token",
        agentId: "agent-1",
        defaultPermissionMode: "unrestricted",
        dmPolicy: "open",
        allowedUsers: [],
        createdAt: "2026-07-09T00:00:00.000Z",
        updatedAt: "2026-07-09T00:00:00.000Z",
      },
    ]);
    const registry = new ChannelRegistry();
    const adapter = createAdapter([]);
    registry.registerAdapter(adapter);
    const deliveries: unknown[] = [];
    const approvalResponses: unknown[] = [];
    registry.setMessageHandler((delivery) => deliveries.push(delivery));
    registry.setApprovalResponseHandler(async (params) => {
      approvalResponses.push(params);
      return true;
    });
    registry.setReady();
    addRoute("slack", {
      accountId: "acct-slack",
      chatId: "C123",
      chatType: "channel",
      threadId: "1712790000.000050",
      agentId: "agent-1",
      conversationId: "conv-1",
      enabled: true,
      createdAt: "2026-07-09T00:00:00.000Z",
    });
    const event = createPendingControlRequestEvent();
    await registry.registerPendingControlRequest({
      ...event,
      kind: "generic_tool_approval",
      toolName: "Bash",
      input: { command: "bun test" },
    });

    await adapter.onMessage?.(
      createInboundMessage("wait, do not run that yet"),
    );

    expect(approvalResponses).toHaveLength(0);
    expect(deliveries).toHaveLength(1);
    expect(registry.hasPendingControlRequest(event.requestId)).toBe(true);
  });

  test("freeform multi-question channel replies approve instead of reprompting", async () => {
    const replies: Array<{
      chatId: string;
      text: string;
      replyToMessageId?: string;
    }> = [];
    const registry = new ChannelRegistry();
    const adapter = createAdapter(replies);
    registry.registerAdapter(adapter);

    const approvalResponses: unknown[] = [];
    registry.setApprovalResponseHandler(async ({ response }) => {
      approvalResponses.push(response);
      return true;
    });

    await registry.registerPendingControlRequest({
      requestId: "req-ask-2",
      kind: "ask_user_question",
      source: {
        channel: "slack",
        senderId: "U123",
        accountId: "acct-slack",
        chatId: "C123",
        chatType: "channel",
        messageId: "1712800000.000100",
        threadId: "1712790000.000050",
        agentId: "agent-1",
        conversationId: "conv-1",
      },
      toolName: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which approach should we use?",
            header: "Approach",
            options: [
              { label: "Fast path", description: "Ship quickly" },
              { label: "Deep refactor", description: "Refactor more" },
            ],
            multiSelect: false,
          },
          {
            question: "Which environment should we test in?",
            header: "Env",
            options: [
              { label: "Staging", description: "Safer rollout path" },
              { label: "Production", description: "Use the live environment" },
            ],
            multiSelect: false,
          },
        ],
      },
    });

    await adapter.onMessage?.(createInboundMessage("deep refactor please"));

    expect(replies).toHaveLength(0);
    expect(approvalResponses).toEqual([
      {
        request_id: "req-ask-2",
        decision: {
          behavior: "allow",
          updated_input: {
            questions: [
              {
                question: "Which approach should we use?",
                header: "Approach",
                options: [
                  { label: "Fast path", description: "Ship quickly" },
                  { label: "Deep refactor", description: "Refactor more" },
                ],
                multiSelect: false,
              },
              {
                question: "Which environment should we test in?",
                header: "Env",
                options: [
                  { label: "Staging", description: "Safer rollout path" },
                  {
                    label: "Production",
                    description: "Use the live environment",
                  },
                ],
                multiSelect: false,
              },
            ],
            answers: {
              "Which approach should we use?": "Deep refactor",
              "Which environment should we test in?":
                "Not specified. Full user reply: deep refactor please",
            },
          },
        },
      },
    ]);
  });

  test("bootstrapped persisted control requests intercept replies before the listener finishes reconnecting", async () => {
    const replies: Array<{
      chatId: string;
      text: string;
      replyToMessageId?: string;
    }> = [];
    __testOverrideLoadPendingControlRequestStore(() => ({
      requests: [createPendingControlRequestEvent()],
    }));

    const registry = new ChannelRegistry();
    const adapter = createAdapter(replies);
    registry.registerAdapter(adapter);

    await adapter.onMessage?.(createInboundMessage("approve"));

    expect(replies).toEqual([
      {
        chatId: "C123",
        text: "I’m reconnecting to Letta Code right now, so I couldn’t use that reply yet. Please send it again in a moment.",
        replyToMessageId: "1712800000.000200",
      },
    ]);
  });

  test("clearing a bootstrapped control request also removes it from the persisted store", () => {
    const saveSnapshots: Array<{ requests: ChannelControlRequestEvent[] }> = [];
    __testOverrideLoadPendingControlRequestStore(() => ({
      requests: [createPendingControlRequestEvent()],
    }));
    __testOverrideSavePendingControlRequestStore((store) => {
      saveSnapshots.push({
        requests: store.requests,
      });
    });

    const registry = new ChannelRegistry();
    registry.clearPendingControlRequest("req-ask-1");

    expect(saveSnapshots.at(-1)).toEqual({ requests: [] });
  });
});
