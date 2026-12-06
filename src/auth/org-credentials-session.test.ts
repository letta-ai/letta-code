import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { TokenResponse } from "@/auth/oauth";
import {
  type OrgCredentials,
  orgCredentialStore,
} from "@/websocket/listener/org-credentials";

import {
  __orgCredentialsTestUtils,
  activateOrgCredentials as activate,
  bindOrgCredentials,
  getOrgAccessToken,
  peekOrgAccessToken,
} from "./org-credentials-session";

const refreshAccessTokenMock = mock(
  async (
    _refreshToken?: string,
    _deviceId?: string,
    _deviceName?: string,
    _signal?: AbortSignal,
  ): Promise<TokenResponse> => {
    throw new Error("refreshAccessToken not mocked");
  },
);

const activateOrgCredentials: typeof activate = (
  organizationId,
  deviceId,
  credentials,
) => activate(organizationId, deviceId, credentials, refreshAccessTokenMock);

describe("org credential session", () => {
  const originalLoad = orgCredentialStore.load;
  const originalSave = orgCredentialStore.save;
  let saved: Record<string, OrgCredentials>;

  beforeEach(() => {
    saved = {};
    orgCredentialStore.load = async (organizationId) =>
      saved[organizationId] ?? {};
    orgCredentialStore.save = async (organizationId, credentials) => {
      saved[organizationId] = credentials;
    };
    refreshAccessTokenMock.mockReset();
  });

  afterEach(() => {
    orgCredentialStore.load = originalLoad;
    orgCredentialStore.save = originalSave;
    __orgCredentialsTestUtils.reset();
  });

  test("refreshes ahead of expiry into the organization slot, never the global sign-in", async () => {
    activateOrgCredentials("org-123", "org-device", {
      apiKey: "stale-org-token",
      refreshToken: "org-refresh-token",
      tokenExpiresAt: Date.now() + 60 * 1000,
    });
    refreshAccessTokenMock.mockResolvedValue({
      access_token: "fresh-org-token",
      refresh_token: "rotated-org-refresh",
      token_type: "Bearer",
      expires_in: 3600,
    });

    const [first, second] = await Promise.all([
      getOrgAccessToken(),
      getOrgAccessToken(),
    ]);

    expect(first).toBe("fresh-org-token");
    expect(second).toBe("fresh-org-token");
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);
    expect(refreshAccessTokenMock).toHaveBeenCalledWith(
      "org-refresh-token",
      "org-device",
      expect.any(String),
    );
    expect(saved["org-123"]).toEqual({
      apiKey: "fresh-org-token",
      refreshToken: "rotated-org-refresh",
      tokenExpiresAt: expect.any(Number),
    });
    expect(peekOrgAccessToken()).toBe("fresh-org-token");
  });

  test("keeps a still-valid token when refresh fails", async () => {
    activateOrgCredentials("org-123", "org-device", {
      apiKey: "still-valid-token",
      refreshToken: "org-refresh-token",
      tokenExpiresAt: Date.now() + 60 * 1000,
    });
    refreshAccessTokenMock.mockRejectedValue(new Error("network"));

    expect(await getOrgAccessToken()).toBe("still-valid-token");
  });

  test("surfaces refresh failure once the token has expired", async () => {
    activateOrgCredentials("org-123", "org-device", {
      apiKey: "expired-token",
      refreshToken: "org-refresh-token",
      tokenExpiresAt: Date.now() - 1000,
    });
    refreshAccessTokenMock.mockRejectedValue(new Error("revoked"));

    await expect(getOrgAccessToken()).rejects.toThrow("revoked");
  });

  test("re-activation for the same organization updates the token in place", async () => {
    activateOrgCredentials("org-123", "org-device", {
      apiKey: "first-token",
      tokenExpiresAt: Date.now() + 60 * 60 * 1000,
    });
    const client = bindOrgCredentials({ apiKey: "ignored" });
    expect(client.apiKey).toBe("first-token");

    activateOrgCredentials("org-123", "org-device", {
      apiKey: "second-token",
      tokenExpiresAt: Date.now() + 60 * 60 * 1000,
    });

    expect(client.apiKey).toBe("second-token");
    expect(await getOrgAccessToken()).toBe("second-token");
  });

  describe("abort-bounded refresh waits (evil-shub round-9 P1)", () => {
    function activateExpiringOrg(): void {
      activateOrgCredentials("org-123", "org-device", {
        apiKey: "stale-org-token",
        refreshToken: "org-refresh-token",
        tokenExpiresAt: Date.now() + 60 * 1000,
      });
    }

    test("a JOINER on an in-flight refresh is released when its own signal fires, while the refresh keeps running for the starter", async () => {
      activateExpiringOrg();
      let resolveRefresh: ((tokens: TokenResponse) => void) | undefined;
      refreshAccessTokenMock.mockImplementation(
        () =>
          new Promise<TokenResponse>((resolve) => {
            resolveRefresh = resolve;
          }),
      );

      const starter = getOrgAccessToken();
      const controller = new AbortController();
      const joinerPending = getOrgAccessToken({ signal: controller.signal });
      if (!joinerPending) throw new Error("expected an active org session");
      const joiner = joinerPending.then(
        () => "resolved",
        (error: unknown) =>
          `rejected:${error instanceof Error ? error.name : "unknown"}`,
      );

      controller.abort(new Error("request budget exceeded"));
      expect(await joiner).toBe("rejected:Error");
      expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);

      resolveRefresh?.({
        access_token: "fresh-org-token",
        refresh_token: "rotated-org-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      });
      expect(await starter).toBe("fresh-org-token");
    });
  });
});
