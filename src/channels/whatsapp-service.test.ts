import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __testOverrideLoadChannelAccounts,
  __testOverrideSaveChannelAccounts,
  clearChannelAccountStores,
} from "@/channels/accounts";
import {
  __testOverrideLoadPairingStore,
  __testOverrideSavePairingStore,
  clearPairingStores,
} from "@/channels/pairing";
import {
  __testOverrideLoadRoutes,
  __testOverrideSaveRoutes,
  clearAllRoutes,
} from "@/channels/routing";
import {
  getChannelConfigSnapshot,
  updateChannelAccountLive,
} from "@/channels/service";
import {
  __testOverrideLoadTargetStore,
  __testOverrideSaveTargetStore,
  clearTargetStores,
} from "@/channels/targets";
import { __testOverrideChannelsRoot } from "./config";

describe("WhatsApp channel service", () => {
  beforeEach(() => {
    clearChannelAccountStores();
    clearAllRoutes();
    clearPairingStores();
    clearTargetStores();
    __testOverrideLoadChannelAccounts(() => []);
    __testOverrideSaveChannelAccounts(() => {});
    __testOverrideLoadRoutes(() => null);
    __testOverrideSaveRoutes(() => {});
    __testOverrideLoadPairingStore(() => null);
    __testOverrideSavePairingStore(() => {});
    __testOverrideLoadTargetStore(() => {});
    __testOverrideSaveTargetStore(() => {});
  });

  afterEach(() => {
    clearChannelAccountStores();
    clearAllRoutes();
    clearPairingStores();
    clearTargetStores();
    __testOverrideLoadChannelAccounts(null);
    __testOverrideSaveChannelAccounts(null);
    __testOverrideLoadRoutes(null);
    __testOverrideSaveRoutes(null);
    __testOverrideLoadPairingStore(null);
    __testOverrideSavePairingStore(null);
    __testOverrideLoadTargetStore(null);
    __testOverrideSaveTargetStore(null);
    __testOverrideChannelsRoot(null);
  });

  test("loads legacy accounts default-off and saves attachment policy as snake_case", () => {
    let savedAccounts: Array<Record<string, unknown>> = [];
    __testOverrideLoadChannelAccounts((channelId) =>
      channelId === "whatsapp"
        ? [
            {
              channel: "whatsapp",
              accountId: "legacy",
              enabled: true,
              dmPolicy: "pairing",
              allowedUsers: [],
              agentId: null,
              selfChatMode: false,
              groupMode: "open",
              createdAt: "2026-04-30T00:00:00.000Z",
              updatedAt: "2026-04-30T00:00:00.000Z",
            },
          ]
        : [],
    );
    __testOverrideSaveChannelAccounts((_channelId, accounts) => {
      savedAccounts = accounts as unknown as Array<Record<string, unknown>>;
    });
    clearChannelAccountStores();

    const snapshot = getChannelConfigSnapshot("whatsapp", "legacy");
    expect(snapshot).toEqual(
      expect.objectContaining({
        attachmentFilter: false,
        attachmentMimeTypes: [],
        attachmentAllowedRecipients: [],
        attachmentAllowedPaths: [],
        attachmentPathRecursive: false,
      }),
    );

    updateChannelAccountLive("whatsapp", "legacy", {
      config: {
        attachment_filter: true,
        attachment_mime_types: ["image/png"],
        attachment_allowed_recipients: ["15551234567"],
        attachment_allowed_paths: ["/tmp/uploads"],
        attachment_path_recursive: true,
      },
    });

    expect(savedAccounts[0]).toEqual(
      expect.objectContaining({
        attachment_filter: true,
        attachment_mime_types: ["image/png"],
        attachment_allowed_recipients: ["15551234567"],
        attachment_allowed_paths: ["/tmp/uploads"],
        attachment_path_recursive: true,
      }),
    );
    expect(savedAccounts[0]).not.toHaveProperty("attachmentFilter");
  });
});
