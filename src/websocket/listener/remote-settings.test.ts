import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeTestDir } from "@/test-utils/test-fs";
import {
  flushRemoteSettingsWrites,
  getRemoteSettingsPath,
  loadRemoteSettings,
  resetRemoteSettingsCache,
  saveRemoteSettings,
  saveRemoteSettingsCwdAssignment,
  saveRemoteSettingsSync,
} from "./remote-settings";

describe("remote settings cwd repair", () => {
  const originalHome = process.env.HOME;
  const originalConfigDir = process.env.LETTA_CONFIG_DIR;
  let tempRoot: string | null = null;

  beforeEach(resetRemoteSettingsCache);

  afterEach(async () => {
    resetRemoteSettingsCache();
    await flushRemoteSettingsWrites();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfigDir;
    if (tempRoot) {
      await removeTestDir(tempRoot);
      tempRoot = null;
    }
  });

  test("product override does not import legacy HOME listener state", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-product-"));
    const fakeHome = path.join(tempRoot, "home");
    const productRoot = path.join(fakeHome, ".dream");
    const liveDirectory = path.join(tempRoot, "legacy-project");
    process.env.HOME = fakeHome;
    process.env.LETTA_CONFIG_DIR = productRoot;
    await mkdir(liveDirectory, { recursive: true });
    await mkdir(path.join(fakeHome, ".letta"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".letta", "cwd-cache.json"),
      JSON.stringify({ "conversation:legacy": liveDirectory }),
    );

    expect(getRemoteSettingsPath()).toBe(
      path.join(productRoot, "remote-settings.json"),
    );
    expect(loadRemoteSettings().cwdMap).toEqual({});
    expect(
      JSON.parse(await readFile(getRemoteSettingsPath(), "utf-8")),
    ).toEqual({ cwdMap: {} });
  });

  test("coalesces asynchronous updates while preserving merged settings", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    process.env.HOME = path.join(tempRoot, "home");

    saveRemoteSettings({
      cwdMap: { "conversation:stale": "/deleted/worktree" },
    });
    saveRemoteSettings({
      cwdMap: { "conversation:live": "/repository/root" },
    });
    await flushRemoteSettingsWrites();

    const persisted = JSON.parse(
      readFileSync(getRemoteSettingsPath(), "utf-8"),
    );
    expect(persisted.cwdMap).toEqual({
      "conversation:live": "/repository/root",
    });
  });

  test("synchronous cwd repair fences a pending permission snapshot", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    process.env.HOME = path.join(tempRoot, "home");

    saveRemoteSettings({
      cwdMap: { "conversation:stale": "/deleted/worktree" },
    });
    saveRemoteSettings({
      permissionModeMap: {
        "conversation:live": { mode: "unrestricted" },
      },
    });
    saveRemoteSettingsSync({
      cwdMap: { "conversation:live": "/repository/root" },
    });
    await flushRemoteSettingsWrites();

    const persisted = JSON.parse(
      readFileSync(getRemoteSettingsPath(), "utf-8"),
    );
    expect(persisted).toMatchObject({
      cwdMap: { "conversation:live": "/repository/root" },
      permissionModeMap: {
        "conversation:live": { mode: "unrestricted" },
      },
    });
  });

  test("replays a cwd deletion after shutdown lock contention", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    process.env.HOME = path.join(tempRoot, "home");
    const settingsPath = getRemoteSettingsPath();
    const staleDirectory = path.join(tempRoot, "recreated-worktree");
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(staleDirectory);
    await writeFile(
      settingsPath,
      JSON.stringify({
        cwdMap: { "conversation:stale": staleDirectory },
      }),
    );

    resetRemoteSettingsCache();
    expect(loadRemoteSettings().cwdMap).toEqual({
      "conversation:stale": staleDirectory,
    });
    await rm(staleDirectory, { recursive: true });
    await writeFile(`${settingsPath}.lock`, `${process.pid}-foreign-owner`);

    saveRemoteSettingsSync({ cwdMap: {} });
    expect(await flushRemoteSettingsWrites()).toBe(false);
    expect(JSON.parse(await readFile(settingsPath, "utf-8")).cwdMap).toEqual({
      "conversation:stale": staleDirectory,
    });
    expect(
      (await readdir(path.dirname(settingsPath))).some((name) =>
        name.includes(".cwd-repair."),
      ),
    ).toBe(true);

    await rm(`${settingsPath}.lock`);
    await mkdir(staleDirectory);
    resetRemoteSettingsCache();
    expect(loadRemoteSettings().cwdMap).toEqual({});
    expect(await flushRemoteSettingsWrites()).toBe(true);
    expect(JSON.parse(await readFile(settingsPath, "utf-8")).cwdMap).toEqual(
      {},
    );
    expect(
      (await readdir(path.dirname(settingsPath))).some((name) =>
        name.includes(".cwd-repair."),
      ),
    ).toBe(false);
  });

  test("orders an explicit same-path assignment after a pending repair", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    process.env.HOME = path.join(tempRoot, "home");
    const settingsPath = getRemoteSettingsPath();
    const reassignedDirectory = path.join(tempRoot, "reassigned");
    const repairId = "repair-before-explicit-reassignment";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(reassignedDirectory);
    await writeFile(
      settingsPath,
      JSON.stringify({
        cwdMap: { "conversation:reassigned": reassignedDirectory },
      }),
    );

    loadRemoteSettings();
    await writeFile(
      `${settingsPath}.cwd-repair.${repairId}.json`,
      JSON.stringify({
        cwdDeletes: { "conversation:reassigned": reassignedDirectory },
        id: repairId,
      }),
    );
    saveRemoteSettingsCwdAssignment(
      "conversation:reassigned",
      reassignedDirectory,
    );

    expect(await flushRemoteSettingsWrites()).toBe(true);
    resetRemoteSettingsCache();
    expect(loadRemoteSettings().cwdMap).toEqual({
      "conversation:reassigned": reassignedDirectory,
    });
  });

  test("replays a fully written repair temp after a pre-rename crash", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    process.env.HOME = path.join(tempRoot, "home");
    const settingsPath = getRemoteSettingsPath();
    const recreatedDirectory = path.join(tempRoot, "recreated-before-replay");
    const repairId = "repair-temp-before-rename";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(recreatedDirectory);
    await writeFile(
      settingsPath,
      JSON.stringify({
        cwdMap: { "conversation:stale": recreatedDirectory },
      }),
    );
    await writeFile(
      `${settingsPath}.cwd-repair.${repairId}.json.123.tmp`,
      JSON.stringify({
        cwdDeletes: { "conversation:stale": recreatedDirectory },
        id: repairId,
      }),
    );

    resetRemoteSettingsCache();
    expect(loadRemoteSettings().cwdMap).toEqual({});
    expect(await flushRemoteSettingsWrites()).toBe(true);
    expect(JSON.parse(await readFile(settingsPath, "utf-8")).cwdMap).toEqual(
      {},
    );
  });

  test("merges entry patches with settings written by another listener", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-remote-settings-"));
    const fakeHome = path.join(tempRoot, "home");
    const localDirectory = path.join(tempRoot, "local");
    const nextLocalDirectory = path.join(tempRoot, "local-next");
    const externalDirectory = path.join(tempRoot, "external");
    process.env.HOME = fakeHome;

    await mkdir(path.dirname(getRemoteSettingsPath()), { recursive: true });
    await Promise.all([
      mkdir(localDirectory),
      mkdir(nextLocalDirectory),
      mkdir(externalDirectory),
    ]);
    await writeFile(
      getRemoteSettingsPath(),
      JSON.stringify({
        cwdMap: { "conversation:local": localDirectory },
        permissionModeMap: {
          "conversation:shared": { mode: "standard" },
        },
      }),
    );
    loadRemoteSettings();

    await writeFile(
      getRemoteSettingsPath(),
      JSON.stringify({
        cwdMap: {
          "conversation:local": localDirectory,
          "conversation:external": externalDirectory,
        },
        permissionModeMap: {
          "conversation:shared": { mode: "unrestricted" },
        },
      }),
    );

    await mkdir(`${getRemoteSettingsPath()}.lock`);
    saveRemoteSettingsSync({
      cwdMap: { "conversation:local": nextLocalDirectory },
    });
    await rm(`${getRemoteSettingsPath()}.lock`, { recursive: true });
    expect(await flushRemoteSettingsWrites()).toBe(true);

    expect(
      JSON.parse(await readFile(getRemoteSettingsPath(), "utf-8")),
    ).toEqual({
      cwdMap: {
        "conversation:local": nextLocalDirectory,
        "conversation:external": externalDirectory,
      },
      permissionModeMap: {
        "conversation:shared": { mode: "unrestricted" },
      },
    });

    await writeFile(
      getRemoteSettingsPath(),
      JSON.stringify({
        cwdMap: {
          "conversation:local": externalDirectory,
          "conversation:external": externalDirectory,
        },
        permissionModeMap: {
          "conversation:shared": { mode: "unrestricted" },
        },
      }),
    );
    saveRemoteSettingsSync({ cwdMap: {} });
    expect(await flushRemoteSettingsWrites()).toBe(true);
    expect(
      JSON.parse(await readFile(getRemoteSettingsPath(), "utf-8")),
    ).toMatchObject({
      cwdMap: {
        "conversation:local": externalDirectory,
        "conversation:external": externalDirectory,
      },
      permissionModeMap: {
        "conversation:shared": { mode: "unrestricted" },
      },
    });
  });
});
