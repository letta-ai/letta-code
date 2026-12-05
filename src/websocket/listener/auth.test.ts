import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type DeviceCodeResponse,
  OAuthRefreshError,
  type TokenResponse,
} from "@/auth/oauth";
import {
  __orgCredentialsTestUtils,
  getOrgAccessToken,
  peekOrgAccessToken,
} from "@/auth/org-credentials-session";
import { settingsManager } from "@/settings-manager";
import {
  __listenerAuthTestUtils,
  ListenerReauthenticationRequiredError,
  resolveListenerReconnectAuth,
  resolveListenerRegistrationOptions,
} from "@/websocket/listener/auth";
import {
  __listenerIdentityTestUtils,
  LISTENER_INSTANCE_ID_ENV,
} from "@/websocket/listener/identity";
import {
  type OrgCredentials,
  orgCredentialStore,
} from "@/websocket/listener/org-credentials";

type ListenerSettings = Awaited<
  ReturnType<typeof settingsManager.getSettingsWithSecureTokens>
>;

const refreshAccessTokenMock = mock(async (): Promise<TokenResponse> => {
  throw new Error("refreshAccessToken not mocked");
});
const requestDeviceCodeMock = mock(async (): Promise<DeviceCodeResponse> => {
  throw new Error("requestDeviceCode not mocked");
});
const pollForTokenMock = mock(async (): Promise<TokenResponse> => {
  throw new Error("pollForToken not mocked");
});
const openInBrowserMock = mock((_url: string) => {});

describe("listener auth", () => {
  const originalGetSettingsWithSecureTokens =
    settingsManager.getSettingsWithSecureTokens;
  const originalUpdateSettings = settingsManager.updateSettings;
  const originalFlush = settingsManager.flush;
  const originalConsoleLog = console.log;
  const originalConsoleWarn = console.warn;
  const originalApiKey = process.env.LETTA_API_KEY;
  const originalBaseUrl = process.env.LETTA_BASE_URL;
  const originalListenerInstanceId = process.env[LISTENER_INSTANCE_ID_ENV];

  let settings: ListenerSettings;
  const updateSettingsMock = mock(() => {});
  const flushMock = mock(async () => {});
  const originalOrgLoad = orgCredentialStore.load;
  const originalOrgSave = orgCredentialStore.save;
  let orgCredentials: Record<string, OrgCredentials>;

  beforeEach(() => {
    settings = { env: {} } as ListenerSettings;
    orgCredentials = {};
    orgCredentialStore.load = async (organizationId) =>
      orgCredentials[organizationId] ?? {};
    orgCredentialStore.save = async (organizationId, credentials) => {
      orgCredentials[organizationId] = credentials;
    };
    refreshAccessTokenMock.mockReset();
    requestDeviceCodeMock.mockReset();
    pollForTokenMock.mockReset();
    openInBrowserMock.mockReset();
    updateSettingsMock.mockReset();
    flushMock.mockReset();
    __listenerAuthTestUtils.setOAuthDepsForTests({
      LETTA_CLOUD_API_URL: "https://api.letta.com",
      refreshAccessToken: refreshAccessTokenMock,
      requestDeviceCode: requestDeviceCodeMock,
      pollForToken: pollForTokenMock,
      openInBrowser: openInBrowserMock,
    });
    settingsManager.getSettingsWithSecureTokens = mock(
      async () => settings,
    ) as typeof settingsManager.getSettingsWithSecureTokens;
    settingsManager.updateSettings =
      updateSettingsMock as typeof settingsManager.updateSettings;
    settingsManager.flush = flushMock as typeof settingsManager.flush;

    delete process.env.LETTA_API_KEY;
    delete process.env.LETTA_BASE_URL;
    delete process.env[LISTENER_INSTANCE_ID_ENV];
    __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
    console.log = mock(() => {}) as typeof console.log;
    console.warn = mock(() => {}) as typeof console.warn;
  });

  afterEach(() => {
    orgCredentialStore.load = originalOrgLoad;
    orgCredentialStore.save = originalOrgSave;
    __orgCredentialsTestUtils.reset();
    settingsManager.getSettingsWithSecureTokens =
      originalGetSettingsWithSecureTokens;
    settingsManager.updateSettings = originalUpdateSettings;
    settingsManager.flush = originalFlush;
    __listenerAuthTestUtils.setOAuthDepsForTests(null);
    console.log = originalConsoleLog;
    console.warn = originalConsoleWarn;

    if (originalApiKey === undefined) {
      delete process.env.LETTA_API_KEY;
    } else {
      process.env.LETTA_API_KEY = originalApiKey;
    }
    if (originalBaseUrl === undefined) {
      delete process.env.LETTA_BASE_URL;
    } else {
      process.env.LETTA_BASE_URL = originalBaseUrl;
    }
    __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
    if (originalListenerInstanceId === undefined) {
      delete process.env[LISTENER_INSTANCE_ID_ENV];
    } else {
      process.env[LISTENER_INSTANCE_ID_ENV] = originalListenerInstanceId;
    }
  });

  test("keeps a still-valid token when proactive refresh fails transiently", async () => {
    settings = {
      ...settings,
      env: { LETTA_API_KEY: "still-valid" },
      refreshToken: "refresh-token",
      tokenExpiresAt: Date.now() + 60_000,
    };
    refreshAccessTokenMock.mockRejectedValue(
      new OAuthRefreshError("auth service unavailable", {
        retryable: true,
        status: 503,
      }),
    );

    expect(
      await resolveListenerReconnectAuth({
        deviceId: "device-id",
        connectionName: "listener-name",
      }),
    ).toEqual({ kind: "ready", apiKey: "still-valid" });
    expect(requestDeviceCodeMock).not.toHaveBeenCalled();
  });

  test("marks transient refresh failure retryable after access expires", async () => {
    settings = {
      ...settings,
      env: { LETTA_API_KEY: "expired" },
      refreshToken: "refresh-token",
      tokenExpiresAt: Date.now() - 1,
    };
    refreshAccessTokenMock.mockRejectedValue(
      new OAuthRefreshError("network unavailable", { retryable: true }),
    );

    expect(
      await resolveListenerReconnectAuth({
        deviceId: "device-id",
        connectionName: "listener-name",
      }),
    ).toEqual({ kind: "retry" });
  });

  test("surfaces revoked refresh credentials without starting device OAuth", async () => {
    settings = {
      ...settings,
      env: { LETTA_API_KEY: "expired" },
      refreshToken: "revoked-refresh-token",
      tokenExpiresAt: Date.now() - 1,
    };
    refreshAccessTokenMock.mockRejectedValue(
      new OAuthRefreshError("invalid_grant", {
        retryable: false,
        status: 400,
        oauthCode: "invalid_grant",
      }),
    );

    await expect(
      resolveListenerReconnectAuth({
        deviceId: "device-id",
        connectionName: "listener-name",
      }),
    ).rejects.toBeInstanceOf(ListenerReauthenticationRequiredError);
    expect(requestDeviceCodeMock).not.toHaveBeenCalled();
  });

  test("signs in to the requested organization without touching the global sign-in", async () => {
    settings = {
      ...settings,
      env: { LETTA_API_KEY: "global-access-token" },
      refreshToken: "global-refresh-token",
    };
    requestDeviceCodeMock.mockResolvedValue({
      device_code: "device-code",
      user_code: "ABCD-EFGH",
      verification_uri: "https://app.letta.com/oauth/device",
      verification_uri_complete:
        "https://app.letta.com/oauth/device?user_code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    });
    pollForTokenMock.mockResolvedValue({
      access_token: "org-access-token",
      refresh_token: "org-refresh-token",
      expires_in: 3600,
      token_type: "Bearer",
    });

    const result = await resolveListenerRegistrationOptions(
      "org-device-id",
      "listener-name",
      { organizationId: "org-123" },
    );

    expect(result.apiKey).toBe("org-access-token");
    expect(result.onCredentialBootstrap).toBeUndefined();
    expect(requestDeviceCodeMock).toHaveBeenCalledWith("org-123");
    expect(pollForTokenMock).toHaveBeenCalledWith(
      "device-code",
      5,
      600,
      "org-device-id",
      "listener-name",
    );
    expect(orgCredentials["org-123"]).toEqual({
      apiKey: "org-access-token",
      refreshToken: "org-refresh-token",
      tokenExpiresAt: expect.any(Number),
    });
    expect(updateSettingsMock).not.toHaveBeenCalled();
    expect(peekOrgAccessToken()).toBe("org-access-token");
    expect(await getOrgAccessToken()).toBe("org-access-token");
  });

  test("refuses a connect token minted for another organization", async () => {
    pollForTokenMock.mockResolvedValue({
      access_token: "org-access-token",
      refresh_token: "org-refresh-token",
      expires_in: 3600,
      token_type: "Bearer",
      organization_id: "org-other",
    });

    await expect(
      resolveListenerRegistrationOptions("org-device-id", "listener-name", {
        organizationId: "org-123",
        connectToken: "dc_preapproved",
      }),
    ).rejects.toThrow(
      "This connect token belongs to organization org-other, not org-123.",
    );
    expect(orgCredentials["org-123"]).toBeUndefined();
    expect(peekOrgAccessToken()).toBeUndefined();
  });

  test("rejects a connect token without an organization", async () => {
    await expect(
      resolveListenerRegistrationOptions("device-id", "listener-name", {
        connectToken: "dc_preapproved",
      }),
    ).rejects.toThrow("--token requires --org");
    expect(pollForTokenMock).not.toHaveBeenCalled();
  });

  test("ignores ambient keys when an organization is requested", async () => {
    process.env.LETTA_API_KEY = "env-access-token";
    orgCredentials["org-123"] = { apiKey: "org-access-token" };

    const result = await resolveListenerRegistrationOptions(
      "org-device-id",
      "listener-name",
      { organizationId: "org-123" },
    );

    expect(result.apiKey).toBe("org-access-token");
    expect(requestDeviceCodeMock).not.toHaveBeenCalled();
    await result.onCredentialBootstrap?.({
      refreshToken: "rt-let-computer-bootstrap",
      expiresIn: 72_000,
    });
    expect(orgCredentials["org-123"]).toEqual({
      apiKey: "org-access-token",
      refreshToken: "rt-let-computer-bootstrap",
      tokenExpiresAt: expect.any(Number),
    });
  });

  test("refreshes an organization token into its own slot on reconnect", async () => {
    orgCredentials["org-123"] = { refreshToken: "org-refresh-token" };
    refreshAccessTokenMock.mockResolvedValue({
      access_token: "org-access-token",
      refresh_token: "rotated-org-refresh-token",
      token_type: "Bearer",
      expires_in: 3600,
    });

    expect(
      await resolveListenerReconnectAuth({
        deviceId: "org-device-id",
        connectionName: "listener-name",
        organizationId: "org-123",
      }),
    ).toEqual({ kind: "ready", apiKey: "org-access-token" });
    expect(refreshAccessTokenMock).toHaveBeenCalledWith(
      "org-refresh-token",
      "org-device-id",
      "listener-name",
    );
    expect(orgCredentials["org-123"]).toEqual({
      apiKey: "org-access-token",
      refreshToken: "rotated-org-refresh-token",
      tokenExpiresAt: expect.any(Number),
    });
    expect(updateSettingsMock).not.toHaveBeenCalled();
    expect(peekOrgAccessToken()).toBe("org-access-token");
  });
});
