import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireUpdateLock,
  checkAndAutoUpdate,
  checkForUpdate,
  getSelfUpdateStatus,
  manualUpdate,
  resolveUpdateInstallRegistryUrl,
  resolveUpdatePackageName,
} from "@/updater/auto-update";

test("Python wheels never query npm or self-install updates", async () => {
  const previous = process.env.LETTA_CODE_DISTRIBUTION;
  process.env.LETTA_CODE_DISTRIBUTION = "pypi";
  try {
    const fetchImpl = mock(() => {
      throw new Error("Python distribution must not contact npm");
    });
    expect(
      (await checkForUpdate(fetchImpl as unknown as typeof fetch))
        .updateAvailable,
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await checkAndAutoUpdate()).toBeUndefined();
    expect(getSelfUpdateStatus().supported).toBe(false);
    expect(getSelfUpdateStatus().manual_command).toContain(
      "uv tool upgrade letta",
    );
    expect(await manualUpdate()).toEqual({
      success: false,
      message: getSelfUpdateStatus().manual_command,
    });
  } finally {
    if (previous === undefined) delete process.env.LETTA_CODE_DISTRIBUTION;
    else process.env.LETTA_CODE_DISTRIBUTION = previous;
  }
});

describe("auto-update ENOTEMPTY handling", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "letta-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe("cleanupOrphanedDirs logic", () => {
    test("removes directories starting with .letta-code-", async () => {
      const lettaAiDir = path.join(testDir, "lib/node_modules/@letta-ai");
      fs.mkdirSync(lettaAiDir, { recursive: true });

      const orphan1 = path.join(lettaAiDir, ".letta-code-abc123");
      const orphan2 = path.join(lettaAiDir, ".letta-code-xyz789");
      fs.mkdirSync(orphan1);
      fs.mkdirSync(orphan2);

      const legitimate = path.join(lettaAiDir, "letta-code");
      const otherPackage = path.join(lettaAiDir, "other-package");
      fs.mkdirSync(legitimate);
      fs.mkdirSync(otherPackage);

      const { readdir, rm } = await import("node:fs/promises");
      const entries = await readdir(lettaAiDir);
      for (const entry of entries) {
        if (entry.startsWith(".letta-code-")) {
          await rm(path.join(lettaAiDir, entry), {
            recursive: true,
            force: true,
          });
        }
      }

      expect(fs.existsSync(orphan1)).toBe(false);
      expect(fs.existsSync(orphan2)).toBe(false);
      expect(fs.existsSync(legitimate)).toBe(true);
      expect(fs.existsSync(otherPackage)).toBe(true);
    });
  });
});

describe("getSelfUpdateStatus", () => {
  let originalArgv1: string;
  let originalDesktopManaged: string | undefined;

  beforeEach(() => {
    originalArgv1 = process.argv[1] || "";
    originalDesktopManaged = process.env.LETTA_CODE_DESKTOP_MANAGED;
    delete process.env.LETTA_CODE_DESKTOP_MANAGED;
  });

  afterEach(() => {
    process.argv[1] = originalArgv1;
    if (originalDesktopManaged !== undefined) {
      process.env.LETTA_CODE_DESKTOP_MANAGED = originalDesktopManaged;
    } else {
      delete process.env.LETTA_CODE_DESKTOP_MANAGED;
    }
  });

  test("disables self-update for packaged Desktop runtimes", () => {
    process.argv[1] =
      "/Applications/Letta.app/Contents/Resources/app.asar.unpacked/node_modules/@letta-ai/letta-code/letta.js";

    const status = getSelfUpdateStatus();

    expect(status.supported).toBe(false);
    expect(status.writable).toBe(false);
    expect(status.reason).toContain("managed by Letta Code Desktop");
    expect(status.manual_command).toBe(
      "Update Letta Code Desktop to upgrade the bundled Letta Code runtime.",
    );
  });
});

describe("update config resolution", () => {
  test("resolveUpdatePackageName ignores command-substitution-like override", () => {
    expect(
      resolveUpdatePackageName({
        LETTA_UPDATE_PACKAGE_NAME: "@scope/pkg$(id)",
      } as NodeJS.ProcessEnv),
    ).toBe("@letta-ai/letta-code");
  });

  test("resolveUpdateInstallRegistryUrl rejects command-substitution-like override", () => {
    expect(
      resolveUpdateInstallRegistryUrl({
        LETTA_UPDATE_INSTALL_REGISTRY_URL: "http://localhost:4873/$(id)",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
  });
});

describe("checkAndAutoUpdate install guards", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "LETTA_CODE_AGENT_ROLE",
    "LETTA_PACKAGE_MANAGER",
    "DISABLE_AUTOUPDATER",
    "LETTA_CODE_DISTRIBUTION",
    "LETTA_UPDATE_REGISTRY_BASE_URL",
  ];
  let originalArgv1: string;
  let testDir: string;
  let lockPath: string;
  const deadPid = 2 ** 30;

  const fetchImpl = mock(() =>
    Promise.resolve(
      new Response(JSON.stringify({ version: "99.0.0" }), { status: 200 }),
    ),
  ) as unknown as typeof fetch;

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.LETTA_PACKAGE_MANAGER = "bun";
    originalArgv1 = process.argv[1] || "";
    process.argv[1] =
      "/usr/local/lib/node_modules/@letta-ai/letta-code/dist/index.js";
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "letta-update-lock-"));
    lockPath = path.join(testDir, "auto-update.lock");
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    process.argv[1] = originalArgv1;
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function installMock() {
    return mock(() => Promise.resolve({ stdout: "", stderr: "" }));
  }

  test("subagent processes never check for or install updates", async () => {
    process.env.LETTA_CODE_AGENT_ROLE = "subagent";
    const runCommand = installMock();
    const fetchSpy = mock(fetchImpl);

    const result = await checkAndAutoUpdate({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      runCommand,
      lockPath,
    });

    expect(result).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  test("skips the install while a live process holds the lock", async () => {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60 * 60e3 }),
    );
    const runCommand = installMock();

    const result = await checkAndAutoUpdate({
      fetchImpl,
      runCommand,
      lockPath,
    });

    expect(result).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
  });

  test("two takeovers of the same stale lock yield exactly one owner", async () => {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, createdAt: Date.now() - 60 * 60e3 }),
    );

    const results = await Promise.all([
      acquireUpdateLock(lockPath),
      acquireUpdateLock(lockPath),
    ]);
    const winners = results.filter((release) => release !== null);

    expect(winners).toHaveLength(1);
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    expect(owner.pid).toBe(process.pid);
    expect(owner.createdAt).toBeGreaterThan(Date.now() - 60e3);
    expect(fs.readdirSync(testDir)).toEqual(["auto-update.lock"]);

    winners[0]?.();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("concurrent update checks run a single install", async () => {
    let finishInstall: () => void = () => {};
    const installDone = new Promise<void>((resolve) => {
      finishInstall = resolve;
    });
    const runCommand = mock(async () => {
      await installDone;
      return { stdout: "", stderr: "" };
    });

    const first = checkAndAutoUpdate({ fetchImpl, runCommand, lockPath });
    while (runCommand.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await checkAndAutoUpdate({ fetchImpl, runCommand, lockPath });
    finishInstall();
    await first;

    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
