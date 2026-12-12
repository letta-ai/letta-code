import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SANDBOX_READONLY_CONFIG_ENV } from "@/sandbox/spec";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import {
  __setSecretGetOverrideForTests,
  setServiceName,
} from "@/utils/secrets";

describe("settings auth cache", () => {
  const originalHome = process.env.HOME;
  const originalIsKeychainAvailable =
    settingsManager.isKeychainAvailable.bind(settingsManager);
  let testHome: string;

  beforeEach(async () => {
    await settingsManager.reset();
    testHome = await mkdtemp(join(tmpdir(), "letta-auth-cache-"));
    process.env.HOME = testHome;
    setServiceName("letta-code-auth-cache-test");
    await settingsManager.initialize();
    settingsManager.isKeychainAvailable = async () => true;
  });

  afterEach(async () => {
    settingsManager.isKeychainAvailable = originalIsKeychainAvailable;
    __setSecretGetOverrideForTests(null);
    await settingsManager.reset();
    await removeTestDir(testHome);
    process.env.HOME = originalHome;
    setServiceName("letta-code");
  });

  test("preserves cached tokens when a later keychain read fails", async () => {
    __setSecretGetOverrideForTests(async ({ name }) => {
      if (name === "letta-api-key") return "sk-listener-cache";
      if (name === "letta-refresh-token") return "rt-listener-cache";
      return null;
    });
    await settingsManager.getSettingsWithSecureTokens();

    __setSecretGetOverrideForTests(async () => {
      throw new Error("User interaction is not allowed");
    });

    const settings = await settingsManager.getSettingsWithSecureTokens();
    expect(settings.env?.LETTA_API_KEY).toBe("sk-listener-cache");
    expect(settings.refreshToken).toBe("rt-listener-cache");
  });

  test("preserves refreshed in-memory tokens over stale keychain entries in readonly config mode", async () => {
    const prevReadOnly = process.env[SANDBOX_READONLY_CONFIG_ENV];
    process.env[SANDBOX_READONLY_CONFIG_ENV] = "1";
    try {
      __setSecretGetOverrideForTests(async ({ name }) => {
        if (name === "letta-api-key") return "sk-stale-keychain";
        if (name === "letta-refresh-token") return "rt-stale-keychain";
        return null;
      });
      const initial = await settingsManager.getSettingsWithSecureTokens();
      expect(initial.env?.LETTA_API_KEY).toBe("sk-stale-keychain");
      expect(initial.refreshToken).toBe("rt-stale-keychain");

      settingsManager.updateSettings({
        env: { LETTA_API_KEY: "sk-refreshed-readonly" },
        refreshToken: "rt-refreshed-readonly",
      });
      await settingsManager.flush();

      const afterRefresh = await settingsManager.getSettingsWithSecureTokens();
      expect(afterRefresh.env?.LETTA_API_KEY).toBe("sk-refreshed-readonly");
      expect(afterRefresh.refreshToken).toBe("rt-refreshed-readonly");
    } finally {
      if (prevReadOnly === undefined) {
        delete process.env[SANDBOX_READONLY_CONFIG_ENV];
      } else {
        process.env[SANDBOX_READONLY_CONFIG_ENV] = prevReadOnly;
      }
    }
  });
});
