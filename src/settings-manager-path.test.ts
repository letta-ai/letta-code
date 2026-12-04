import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveSettings as saveLegacySettings } from "@/settings";
import { settingsManager, shouldPersistSessionState } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import {
  isHomeWorkingDirectory,
  resolveGlobalConfigDir,
  resolveGlobalSettingsPath,
} from "@/utils/settings-path";

const originalHome = process.env.HOME;
const originalConfigDir = process.env.LETTA_CONFIG_DIR;
const originalSkipKeychain = process.env.LETTA_SKIP_KEYCHAIN_CHECK;
let testHomeDir: string;

beforeEach(async () => {
  await settingsManager.reset();
  testHomeDir = await mkdtemp(join(tmpdir(), "letta-settings-path-"));
  process.env.HOME = testHomeDir;
  delete process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_SKIP_KEYCHAIN_CHECK = "1";
});

afterEach(async () => {
  await settingsManager.reset();
  await removeTestDir(testHomeDir);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = originalConfigDir;
  if (originalSkipKeychain === undefined)
    delete process.env.LETTA_SKIP_KEYCHAIN_CHECK;
  else process.env.LETTA_SKIP_KEYCHAIN_CHECK = originalSkipKeychain;
});

describe("global settings path", () => {
  test("defaults to the existing ~/.letta settings file", () => {
    expect(resolveGlobalSettingsPath({}, "/Users/alice")).toBe(
      join("/Users/alice", ".letta", "settings.json"),
    );
  });

  test("accepts an absolute host-provided settings path", () => {
    expect(
      resolveGlobalConfigDir(
        { LETTA_CONFIG_DIR: "/Users/alice/.dream" },
        "/fallback",
      ),
    ).toBe(join("/Users/alice", ".dream"));
    expect(
      resolveGlobalSettingsPath(
        { LETTA_CONFIG_DIR: "/Users/alice/.dream" },
        "/fallback",
      ),
    ).toBe(join("/Users/alice", ".dream", "settings.json"));
  });

  test("rejects a relative host-provided settings path", () => {
    expect(() =>
      resolveGlobalSettingsPath({ LETTA_CONFIG_DIR: ".dream" }, "/fallback"),
    ).toThrow("LETTA_CONFIG_DIR must be absolute");
  });

  test.skipIf(process.platform === "win32")(
    "recognizes HOME through a filesystem alias",
    async () => {
      const realHome = join(testHomeDir, "real-home");
      const linkedHome = join(testHomeDir, "linked-home");
      await mkdir(realHome);
      await symlink(realHome, linkedHome);

      expect(isHomeWorkingDirectory(realHome, { HOME: linkedHome })).toBe(true);
    },
  );

  test("persists file-backed credentials only at the host-provided path", async () => {
    const settingsPath = join(testHomeDir, ".dream", "settings.json");
    const lettaSettingsPath = join(testHomeDir, ".letta", "settings.json");
    process.env.LETTA_CONFIG_DIR = join(testHomeDir, ".dream");
    await Bun.write(lettaSettingsPath, JSON.stringify({ sentinel: "letta" }));

    await settingsManager.initialize();
    settingsManager.updateSettings({
      env: { LETTA_API_KEY: "dream-access-token" },
      preferredBackendMode: "api",
      refreshToken: "dream-refresh-token",
      tokenExpiresAt: 123,
    });
    await settingsManager.flush();

    const persisted = JSON.parse(await readFile(settingsPath, "utf8")) as {
      env?: Record<string, string>;
      refreshToken?: string;
      tokenExpiresAt?: number;
    };
    expect(persisted.env?.LETTA_API_KEY).toBe("dream-access-token");
    expect(persisted.refreshToken).toBe("dream-refresh-token");
    expect(persisted.tokenExpiresAt).toBe(123);
    expect(settingsManager.readStartupBackendSettingsSync()).toEqual({
      preferredBackendMode: "api",
      envBaseUrl: undefined,
    });
    expect(await readFile(lettaSettingsPath, "utf8")).toBe(
      JSON.stringify({ sentinel: "letta" }),
    );

    if (process.platform !== "win32") {
      expect((await stat(join(testHomeDir, ".dream"))).mode & 0o777).toBe(
        0o700,
      );
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    }

    await settingsManager.logout();
    const signedOut = JSON.parse(await readFile(settingsPath, "utf8")) as {
      env?: Record<string, string>;
      refreshToken?: string;
    };
    expect(signedOut.env?.LETTA_API_KEY).toBeUndefined();
    expect(signedOut.refreshToken).toBeUndefined();
    expect(await readFile(lettaSettingsPath, "utf8")).toBe(
      JSON.stringify({ sentinel: "letta" }),
    );
  });

  test("routes the legacy global settings writer through the same config directory", async () => {
    process.env.LETTA_CONFIG_DIR = join(testHomeDir, ".dream");

    await saveLegacySettings({
      globalSharedBlockIds: {},
      lastAgent: "agent-dream",
      tokenStreaming: false,
    });

    expect(
      JSON.parse(
        await readFile(join(testHomeDir, ".dream", "settings.json"), "utf8"),
      ),
    ).toMatchObject({ lastAgent: "agent-dream" });
    expect(existsSync(join(testHomeDir, ".letta", "settings.json"))).toBe(
      false,
    );
  });

  test("skips all disk writes silently when LETTA_SANDBOX_READONLY_CONFIG=1", async () => {
    const prevReadOnly = process.env.LETTA_SANDBOX_READONLY_CONFIG;
    const roConfigDir = join(testHomeDir, "ro-config");
    const roProjectDir = join(testHomeDir, "ro-project");
    await mkdir(roConfigDir, { recursive: true });
    await mkdir(roProjectDir, { recursive: true });
    process.env.LETTA_CONFIG_DIR = roConfigDir;
    process.env.LETTA_SANDBOX_READONLY_CONFIG = "1";
    const errorSpy = spyOn(console, "error");
    if (process.platform !== "win32") {
      await chmod(roConfigDir, 0o555);
      await chmod(roProjectDir, 0o555);
    }
    try {
      expect(shouldPersistSessionState()).toBe(false);
      await settingsManager.initialize();
      expect(existsSync(join(roConfigDir, "settings.json"))).toBe(false);

      settingsManager.updateSettings({
        lastAgent: "agent-ro",
        env: { LETTA_API_KEY: "ephemeral-key" },
      });
      await settingsManager.loadProjectSettings(roProjectDir);
      settingsManager.updateProjectSettings({}, roProjectDir);
      await settingsManager.loadLocalProjectSettings(roProjectDir);
      settingsManager.persistSession("agent-ro", "conv-ro", roProjectDir);
      await settingsManager.flush();
      await settingsManager.logout();

      expect(existsSync(join(roConfigDir, "settings.json"))).toBe(false);
      expect(existsSync(join(roProjectDir, ".letta"))).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      if (process.platform !== "win32") {
        await chmod(roConfigDir, 0o755);
        await chmod(roProjectDir, 0o755);
      }
      errorSpy.mockRestore();
      if (prevReadOnly === undefined) {
        delete process.env.LETTA_SANDBOX_READONLY_CONFIG;
      } else {
        process.env.LETTA_SANDBOX_READONLY_CONFIG = prevReadOnly;
      }
    }
  });
});
