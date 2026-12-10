import { afterEach, describe, expect, test } from "bun:test";
import {
  buildChannelCommandDeniedMessage,
  buildChannelWhoamiMessage,
  type ChannelAccessAccount,
  canRunChannelCommand,
  evaluateChannelSenderAccess,
  floorOnlyChannelCommandGate,
  resolveChannelCommandGate,
} from "@/channels/access-control";
import { tryHandleChannelSlashCommand } from "@/channels/commands";
import type { ChannelAdapter, ChannelChatType } from "@/channels/types";

const ENV_KEYS = [
  "LETTA_CHANNELS_ALLOWED_USERS",
  "LETTA_CHANNELS_ADMIN_USERS",
  "LETTA_CHANNELS_ALLOW_ALL_USERS",
  "LETTA_TESTCHAN_ALLOWED_USERS",
  "LETTA_TESTCHAN_ADMIN_USERS",
  "LETTA_TESTCHAN_ALLOW_ALL_USERS",
];

const savedEnv = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of ENV_KEYS) {
    const saved = savedEnv.get(key);
    if (saved === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved;
    }
  }
});

function makeAccount(
  overrides: Partial<ChannelAccessAccount> = {},
): ChannelAccessAccount {
  return {
    accountId: "acct-1",
    dmPolicy: "open",
    allowedUsers: [],
    ...overrides,
  };
}

function evaluate(params: {
  account: ChannelAccessAccount;
  senderId?: string;
  chatType?: ChannelChatType;
  channelId?: string;
}) {
  return evaluateChannelSenderAccess({
    account: params.account,
    channelId: params.channelId ?? "testchan",
    senderId: params.senderId ?? "user-1",
    chatType: params.chatType,
  });
}

describe("evaluateChannelSenderAccess — DM scope", () => {
  test("allowlist policy denies unlisted and allows listed senders", () => {
    const account = makeAccount({
      dmPolicy: "allowlist",
      allowedUsers: ["user-2"],
    });
    expect(evaluate({ account })).toBe("deny");
    expect(evaluate({ account, senderId: "user-2" })).toBe("allow");
  });

  test("pairing policy asks unapproved senders to pair", () => {
    const account = makeAccount({ dmPolicy: "pairing" });
    expect(evaluate({ account })).toBe("pair");
  });

  test("slack legacy pairing default behaves as open", () => {
    const account = makeAccount({ dmPolicy: "pairing" });
    expect(evaluate({ account, channelId: "slack" })).toBe("allow");
  });
});

describe("evaluateChannelSenderAccess — group scope", () => {
  test("groupPolicy allowlist denies unlisted group senders silently", () => {
    const account = makeAccount({
      groupPolicy: "allowlist",
      allowedUsers: ["user-2"],
    });
    expect(evaluate({ account, chatType: "channel" })).toBe("deny");
    expect(evaluate({ account, chatType: "channel", senderId: "user-2" })).toBe(
      "allow",
    );
  });
});

describe("evaluateChannelSenderAccess — env allowlists", () => {
  test("global env allowlist restricts every scope once configured", () => {
    process.env.LETTA_CHANNELS_ALLOWED_USERS = "user-9";
    const account = makeAccount();
    expect(evaluate({ account })).toBe("deny");
    expect(evaluate({ account, chatType: "channel" })).toBe("deny");
    expect(evaluate({ account, senderId: "user-9" })).toBe("allow");
    expect(evaluate({ account, chatType: "channel", senderId: "user-9" })).toBe(
      "allow",
    );
  });

  test("env allowlist overrides slack legacy-open pairing default", () => {
    process.env.LETTA_CHANNELS_ALLOWED_USERS = "user-9";
    const account = makeAccount({ dmPolicy: "pairing" });
    expect(evaluate({ account, channelId: "slack" })).toBe("deny");
  });
});

describe("channel command tiers", () => {
  test("admins can run everything; users get the self-service floor", () => {
    const account = makeAccount({ adminUsers: ["admin-1"] });
    const adminGate = resolveChannelCommandGate({
      account,
      channelId: "testchan",
      senderId: "admin-1",
    });
    expect(adminGate.isAdmin).toBe(true);
    expect(canRunChannelCommand(adminGate, "pause")).toBe(true);

    const userGate = resolveChannelCommandGate({
      account,
      channelId: "testchan",
      senderId: "user-1",
    });
    expect(userGate.enabled).toBe(true);
    expect(userGate.isAdmin).toBe(false);
    expect(canRunChannelCommand(userGate, "help")).toBe(true);
    expect(canRunChannelCommand(userGate, "status")).toBe(true);
    expect(canRunChannelCommand(userGate, "whoami")).toBe(true);
    expect(canRunChannelCommand(userGate, "new")).toBe(true);
    expect(canRunChannelCommand(userGate, "pause")).toBe(false);
    expect(canRunChannelCommand(userGate, "model")).toBe(false);
    expect(canRunChannelCommand(userGate, "reload")).toBe(false);
  });

  test("admin matching uses channel identity normalization", () => {
    const whatsappGate = resolveChannelCommandGate({
      account: makeAccount({ adminUsers: ["+1234567890"] }),
      channelId: "whatsapp",
      senderId: "1234567890",
    });
    expect(whatsappGate.isAdmin).toBe(true);

    const signalGate = resolveChannelCommandGate({
      account: makeAccount({ adminUsers: ["signal:+15551234567"] }),
      channelId: "signal",
      senderId: "+15551234567",
    });
    expect(signalGate.isAdmin).toBe(true);

    const exactGate = resolveChannelCommandGate({
      account: makeAccount({ adminUsers: ["+1234567890"] }),
      channelId: "testchan",
      senderId: "1234567890",
    });
    expect(exactGate.isAdmin).toBe(false);
  });

  test("pre-pairing floor gate blocks privileged commands regardless of admins", () => {
    const gate = floorOnlyChannelCommandGate();
    expect(gate.enabled).toBe(true);
    expect(canRunChannelCommand(gate, "help")).toBe(true);
    expect(canRunChannelCommand(gate, "status")).toBe(true);
    expect(canRunChannelCommand(gate, "whoami")).toBe(true);
    expect(canRunChannelCommand(gate, "new")).toBe(true);
    expect(canRunChannelCommand(gate, "cancel")).toBe(false);
    expect(canRunChannelCommand(gate, "model")).toBe(false);
    expect(canRunChannelCommand(gate, "pause")).toBe(false);
    expect(canRunChannelCommand(gate, "reload")).toBe(false);

    const denial = buildChannelCommandDeniedMessage("testchan", "cancel", gate);
    expect(denial).toContain("available after pairing completes");

    const whoami = buildChannelWhoamiMessage(
      { channel: "testchan", senderId: "user-1", chatType: "direct" },
      gate,
    );
    expect(whoami).toContain("Tier: pending pairing");
  });
});

describe("tryHandleChannelSlashCommand gating", () => {
  function makeAdapter(replies: { chatId: string; text: string }[]) {
    return {
      id: "testchan",
      channelId: "testchan",
      name: "testchan",
      async start() {},
      async stop() {},
      isRunning: () => true,
      async sendMessage() {
        return { messageId: "sent-1" };
      },
      async sendDirectReply(chatId: string, text: string) {
        replies.push({ chatId, text });
      },
    } as unknown as ChannelAdapter;
  }

  const baseMsg = {
    channel: "testchan",
    chatId: "chat-1",
    senderId: "user-1",
    senderName: "Sam",
    text: "/pause",
    timestamp: 0,
  };

  test("non-admins are blocked from gated commands", async () => {
    const replies: { chatId: string; text: string }[] = [];
    const gate = resolveChannelCommandGate({
      account: makeAccount({ adminUsers: ["admin-1"] }),
      channelId: "testchan",
      senderId: "user-1",
    });
    const handled = await tryHandleChannelSlashCommand(
      makeAdapter(replies),
      baseMsg,
      { commandGate: gate },
    );
    expect(handled).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toContain("limited to admins");
  });
});
