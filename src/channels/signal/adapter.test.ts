import { describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testOverrideChannelsRoot } from "@/channels/config";
import type { SignalChannelAccount } from "@/channels/types";
import { createSignalAdapter } from "./adapter";
import { signalInboundFromSseEvent } from "./inbound";
import type { SignalClientLike } from "./internal-types";
import { __testOverrideSignalAttachmentSearchDirs } from "./media";

function signalAccount(
  overrides: Partial<SignalChannelAccount> = {},
): SignalChannelAccount {
  return {
    channel: "signal",
    accountId: "personal",
    displayName: "Signal",
    enabled: true,
    dmPolicy: "pairing",
    allowedUsers: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    baseUrl: "http://127.0.0.1:8080",
    account: "+15555550100",
    accountUuid: "self-uuid",
    agentId: "agent-signal",
    selfChatMode: false,
    groupMode: "disabled",
    ...overrides,
  };
}

function receiveEvent(data: unknown) {
  return {
    event: "receive",
    data: JSON.stringify(data),
  };
}

describe("signalInboundFromSseEvent", () => {
  test("drops events for other signal accounts", () => {
    expect(
      signalInboundFromSseEvent(
        receiveEvent({
          account: "+15555550999",
          envelope: {
            sourceNumber: "+15555550123",
            timestamp: 123,
            dataMessage: { message: "wrong account" },
          },
        }),
        signalAccount({ account: "+15555550100" }),
      ),
    ).toBeNull();
  });

  test("drops non-self direct messages in self-chat mode", () => {
    expect(
      signalInboundFromSseEvent(
        receiveEvent({
          envelope: {
            sourceNumber: "+15555550123",
            timestamp: 123,
            dataMessage: { message: "hello" },
          },
        }),
        signalAccount({ selfChatMode: true }),
      ),
    ).toBeNull();
  });

  test("does not resolve attachment paths outside attachment dirs", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "signal-traversal-media-test-"));
    const attachmentsDir = join(tempDir, "attachments");
    mkdirSync(attachmentsDir, { recursive: true });
    __testOverrideChannelsRoot(join(tempDir, "channels"));
    __testOverrideSignalAttachmentSearchDirs([attachmentsDir]);
    try {
      const secretBytes = Buffer.from("not-a-signal-attachment");
      writeFileSync(join(tempDir, "secret.jpg"), secretBytes);

      const msg = signalInboundFromSseEvent(
        receiveEvent({
          envelope: {
            sourceNumber: "+15555550123",
            sourceName: "Alice",
            timestamp: 334,
            dataMessage: {
              timestamp: 334,
              attachments: [
                {
                  id: "att-escape",
                  contentType: "image/jpeg",
                  storedFilename: "attachments/../secret.jpg",
                  size: secretBytes.byteLength,
                },
              ],
            },
          },
        }),
        signalAccount({ downloadMedia: true }),
      );

      expect(msg?.text).toBe("[image attached]");
      expect(msg?.attachments).toBeUndefined();
    } finally {
      __testOverrideSignalAttachmentSearchDirs(null);
      __testOverrideChannelsRoot(null);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("SignalChannelAdapter", () => {
  test("self-chat mode blocks outbound sends to non-self targets", async () => {
    const sendMessage = mock(async () => "123");
    const client: SignalClientLike = {
      check: async () => undefined,
      sendMessage,
      sendReaction: async () => undefined,
      sendTyping: async () => undefined,
      streamEvents: async () => undefined,
    };
    const adapter = createSignalAdapter(signalAccount({ selfChatMode: true }), {
      client,
    });

    await expect(
      adapter.sendMessage({
        channel: "signal",
        accountId: "personal",
        chatId: "signal:+15555550123",
        text: "do not send",
      }),
    ).rejects.toThrow(/self-chat mode/);
    expect(sendMessage).not.toHaveBeenCalled();

    await adapter.sendMessage({
      channel: "signal",
      accountId: "personal",
      chatId: "signal:+15555550100",
      text: "note to self",
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  test("stop resolves while the event loop is sleeping before retry", async () => {
    let resolveFirstStream: (() => void) | null = null;
    const firstStream = new Promise<void>((resolve) => {
      resolveFirstStream = resolve;
    });
    const client: SignalClientLike = {
      check: async () => undefined,
      sendMessage: async () => "1",
      sendReaction: async () => undefined,
      sendTyping: async () => undefined,
      streamEvents: async () => {
        resolveFirstStream?.();
        throw new Error("stream failed");
      },
    };
    const adapter = createSignalAdapter(signalAccount(), {
      client,
      retryMs: 60_000,
    });
    const originalConsoleError = console.error;
    console.error = () => undefined;
    try {
      await adapter.start();
      await firstStream;
      await new Promise((resolve) => setTimeout(resolve, 0));

      const stopResult = await Promise.race([
        adapter.stop().then(() => "stopped"),
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 100)),
      ]);

      expect(stopResult).toBe("stopped");
      expect(adapter.isRunning()).toBe(false);
    } finally {
      console.error = originalConsoleError;
    }
  });
});
