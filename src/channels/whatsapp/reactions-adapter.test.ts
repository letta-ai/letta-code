import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundChannelMessage } from "@/channels/types";
import {
  createWhatsAppAdapter,
  type WhatsAppAdapterDependencies,
} from "./adapter";
import { createLidStore } from "./lid-store";

const PHONE = "15550000001@s.whatsapp.net";
const REACTOR = "15550000002@s.whatsapp.net";
const GROUP = "120363-987@g.us";

const temporaryDirectories: string[] = [];
const trackedAdapters: Array<ReturnType<typeof createWhatsAppAdapter>> = [];

const account = {
  channel: "whatsapp" as const,
  accountId: "reaction-adapter",
  displayName: "WhatsApp",
  enabled: true,
  dmPolicy: "pairing" as const,
  allowedUsers: [],
  agentId: "agent-1",
  selfChatMode: false,
  groupMode: "open" as const,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "whatsapp-reactions-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function reactionEntry(
  overrides: {
    chatId?: string;
    targetId?: string;
    reactionId?: string;
    targetFromMe?: boolean;
    reactionFromMe?: boolean;
    participant?: string;
    senderPn?: string;
    senderLid?: string;
    participantPn?: string;
    participantLid?: string;
    text?: unknown;
    senderTimestampMs?: unknown;
  } = {},
): Record<string, unknown> {
  const chatId = overrides.chatId ?? REACTOR;
  return {
    key: {
      remoteJid: chatId,
      id: overrides.targetId ?? "target-message",
      fromMe: overrides.targetFromMe ?? true,
    },
    reaction: {
      key: {
        remoteJid: chatId,
        id: overrides.reactionId ?? "reaction-event",
        fromMe: overrides.reactionFromMe ?? false,
        ...(overrides.participant === undefined
          ? {}
          : { participant: overrides.participant }),
        ...(overrides.senderPn === undefined
          ? {}
          : { senderPn: overrides.senderPn }),
        ...(overrides.senderLid === undefined
          ? {}
          : { senderLid: overrides.senderLid }),
        ...(overrides.participantPn === undefined
          ? {}
          : { participantPn: overrides.participantPn }),
        ...(overrides.participantLid === undefined
          ? {}
          : { participantLid: overrides.participantLid }),
      },
      text: overrides.text === undefined ? "👍" : overrides.text,
      senderTimestampMs:
        overrides.senderTimestampMs === undefined
          ? Date.now()
          : overrides.senderTimestampMs,
    },
  };
}

function makeHarness(
  options: {
    account?: Omit<Partial<typeof account>, "groupMode"> & {
      groupMode?: "disabled" | "mention" | "open";
    };
    lidEntries?: Array<{ lid: string; phone: string }>;
    deliver?: (message: InboundChannelMessage) => Promise<void> | void;
    outboundMessageId?: string;
  } = {},
) {
  const directory = temporaryDirectory();
  const lidPath = join(directory, "lid-mappings.json");
  if (options.lidEntries) {
    writeFileSync(lidPath, JSON.stringify({ entries: options.lidEntries }));
  }
  const delivered: InboundChannelMessage[] = [];
  const eventNames: string[] = [];
  const sentMessages: Array<{
    jid: string;
    payload: Record<string, unknown>;
    options?: Record<string, unknown>;
  }> = [];
  const handlers = new Map<string, (payload: unknown) => unknown>();
  let connectionUpdate: ((update: unknown) => void) | undefined;
  let readCalls = 0;
  const outboundId = options.outboundMessageId ?? "sent-echo";
  const socket = {
    ev: {
      on(event: string, handler: (payload: unknown) => unknown) {
        eventNames.push(event);
        handlers.set(event, handler);
      },
    },
    user: { id: PHONE, lid: "999999@lid" },
    ws: { close() {} },
    readMessages() {
      readCalls += 1;
      return Promise.resolve();
    },
    async sendMessage(
      jid: string,
      payload: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      sentMessages.push({ jid, payload, options });
      return { key: { id: outboundId, fromMe: true, remoteJid: jid } };
    },
    async sendPresenceUpdate() {},
  };
  const createSocket: NonNullable<
    WhatsAppAdapterDependencies["createSocket"]
  > = async (params) => {
    connectionUpdate = params.onConnectionUpdate as unknown as (
      update: unknown,
    ) => void;
    return {
      sock: socket,
      saveCreds: async () => undefined,
      DisconnectReason: {},
      release: () => undefined,
    };
  };
  const adapter = createWhatsAppAdapter(
    { ...account, ...options.account },
    {
      createSocket,
      loadRuntimeModule: async () => ({}),
      lidStore: createLidStore(lidPath),
    },
  );
  adapter.onMessage = async (message) => {
    delivered.push(message);
    await options.deliver?.(message);
  };
  trackedAdapters.push(adapter);

  return {
    adapter,
    delivered,
    eventNames,
    sentMessages,
    readCalls: () => readCalls,
    async start() {
      await adapter.start();
      connectionUpdate?.({ connection: "open" });
    },
    async emit(entries: unknown[]) {
      await handlers.get("messages.reaction")?.(entries);
    },
    async emitUpsert(messages: unknown[], type: string = "notify") {
      await handlers.get("messages.upsert")?.({ type, messages });
    },
  };
}

afterEach(async () => {
  try {
    for (const adapter of trackedAdapters) {
      await adapter.stop().catch(() => undefined);
    }
  } finally {
    trackedAdapters.length = 0;
    for (const directory of temporaryDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
    temporaryDirectories.length = 0;
  }
});

describe("WhatsApp reaction adapter integration", () => {
  test("resolves known direct LIDs and fails closed for unknown/conflicting LIDs", async () => {
    const known = makeHarness({
      lidEntries: [{ lid: "777777@lid", phone: REACTOR }],
    });
    await known.start();
    await known.emit([
      reactionEntry({
        chatId: "777777@lid",
        participant: "777777@lid",
      }),
    ]);
    expect(known.delivered[0]?.chatId).toBe(REACTOR);
    expect(known.delivered[0]?.senderId).toBe("15550000002");
    expect(known.delivered[0]?.reaction?.targetSenderId).toBe("15550000001");

    const unknown = makeHarness();
    await unknown.start();
    await unknown.emit([
      reactionEntry({
        chatId: "888888@lid",
        participant: "888888@lid",
      }),
    ]);
    expect(unknown.delivered).toHaveLength(0);

    const conflicting = makeHarness({
      lidEntries: [
        { lid: "999888@lid", phone: REACTOR },
        { lid: "999888@lid", phone: "15550000003@s.whatsapp.net" },
      ],
    });
    await conflicting.start();
    await conflicting.emit([
      reactionEntry({
        chatId: "999888@lid",
        participant: "999888@lid",
      }),
    ]);
    expect(conflicting.delivered).toHaveLength(0);
  });

  test("rejects an outbound reaction target stored for another chat", async () => {
    const harness = makeHarness();
    await harness.start();
    await harness.emitUpsert([
      {
        key: {
          remoteJid: REACTOR,
          id: "cross-chat-target",
          fromMe: false,
        },
        message: { conversation: "direct message" },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    ]);

    await expect(
      harness.adapter.sendMessage({
        channel: "whatsapp",
        accountId: account.accountId,
        chatId: "15550000003@s.whatsapp.net",
        text: "",
        reaction: "👍",
        targetMessageId: "cross-chat-target",
      }),
    ).rejects.toThrow(/different chat/);
    expect(harness.sentMessages).toHaveLength(0);
  });

  test("rejects group outbound reactions after target-key state is gone", async () => {
    const harness = makeHarness();
    await harness.start();
    await expect(
      harness.adapter.sendMessage({
        channel: "whatsapp",
        accountId: account.accountId,
        chatId: GROUP,
        text: "",
        reaction: "👍",
        targetMessageId: "missing-group-target",
      }),
    ).rejects.toThrow(/current adapter process/);
    expect(harness.sentMessages).toHaveLength(0);
  });

  test("enforces group policy and preserves mention semantics", async () => {
    const cases: Array<{
      groupMode: "disabled" | "mention" | "open";
      allowedGroups?: string[];
      expected: boolean;
      id: string;
    }> = [
      { groupMode: "disabled", expected: false, id: "group-disabled" },
      { groupMode: "open", expected: true, id: "group-open" },
      {
        groupMode: "open",
        allowedGroups: ["120363-other@g.us"],
        expected: false,
        id: "group-denied",
      },
      {
        groupMode: "mention",
        allowedGroups: [GROUP],
        expected: true,
        id: "group-mention",
      },
    ];
    for (const policy of cases) {
      const harness = makeHarness({ account: policy });
      await harness.start();
      await harness.emit([
        reactionEntry({
          chatId: GROUP,
          reactionId: policy.id,
          participant: REACTOR,
        }),
      ]);
      expect(harness.delivered).toHaveLength(policy.expected ? 1 : 0);
      if (policy.expected) {
        expect(harness.delivered[0]?.chatType).toBe("channel");
        expect(harness.delivered[0]?.isMention).toBe(
          policy.groupMode === "mention",
        );
      }
    }
  });

  test("drops non-owned targets and own reaction envelopes", async () => {
    const harness = makeHarness();
    await harness.start();
    await harness.emit([
      reactionEntry({ targetId: "not-ours", targetFromMe: false }),
      reactionEntry({ reactionId: "own-reaction", reactionFromMe: true }),
    ]);
    expect(harness.delivered).toHaveLength(0);
  });

  test("drops old, sent-echo, and duplicate reaction events", async () => {
    const harness = makeHarness();
    await harness.start();
    await harness.emit([
      reactionEntry({
        reactionId: "old",
        senderTimestampMs: Date.now() - 10_000,
      }),
    ]);
    await harness.emit([
      reactionEntry({ reactionId: "duplicate" }),
      reactionEntry({ reactionId: "duplicate" }),
    ]);
    await harness.adapter.sendMessage({
      channel: "whatsapp",
      accountId: account.accountId,
      chatId: REACTOR,
      text: "",
      reaction: "👍",
      targetMessageId: "target-message",
    });
    await harness.emit([reactionEntry({ reactionId: "sent-echo" })]);
    expect(harness.delivered).toHaveLength(1);
    expect(harness.delivered[0]?.messageId).toBe("duplicate");
  });

  test("deduplicates reaction IDs within a canonical chat only", async () => {
    const harness = makeHarness();
    await harness.start();
    await harness.emit([
      reactionEntry({
        chatId: REACTOR,
        reactionId: "shared-id",
        participant: REACTOR,
      }),
      reactionEntry({
        chatId: "15550000003@s.whatsapp.net",
        reactionId: "shared-id",
        participant: "15550000003@s.whatsapp.net",
      }),
      reactionEntry({
        chatId: REACTOR,
        reactionId: "shared-id",
        participant: REACTOR,
      }),
    ]);
    expect(harness.delivered.map((message) => message.chatId)).toEqual([
      REACTOR,
      "15550000003@s.whatsapp.net",
    ]);
  });

  test("replays a reaction claimed by a stale socket generation", async () => {
    const harness = makeHarness();
    await harness.start();
    const reaction = reactionEntry({
      chatId: GROUP,
      reactionId: "replayed-reaction",
      participant: REACTOR,
    });

    const staleDelivery = harness.emit([reaction]);
    await harness.adapter.stop();
    await harness.start();
    await staleDelivery;
    await harness.emit([reaction]);

    expect(harness.delivered.map((message) => message.messageId)).toEqual([
      "replayed-reaction",
    ]);
  });
});
