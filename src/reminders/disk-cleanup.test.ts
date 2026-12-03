import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MANAGED_CLOUD_RUNTIME_ENV } from "@/managed-cloud-runtime";
import { DiskReserve, setDiskReserve } from "@/utils/disk-reserve";
import { cleanSandboxDisk } from "./disk-cleanup";
import { checkDiskSpaceNow, resetDiskSpaceAlertForTests } from "./disk-space";

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  resetDiskSpaceAlertForTests();
});

test.each([false, true])(
  "cleans the sandbox in stages (emergency=%s)",
  async (emergency) => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), "disk-cleanup-test-"),
    );
    root = directory;
    const nowMs = Date.now();
    const create = async (name: string, ageMinutes: number) => {
      const file = join(directory, name);
      const mtime = new Date(nowMs - ageMinutes * 60_000);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "sample");
      await utimes(file, mtime, mtime);
    };
    await Promise.all([
      create(".cache/pip/cache-file", 0),
      create("downloads/oldest", 40),
      create("downloads/old", 20),
      create("downloads/recent", 5),
      create("tmp/old", 40),
      create("tmp/recent", 20),
      create("tmp/letta-code.log.1", 40),
      create("tmp/letta-desktop-state", 40),
      create("tmp/letta-background-live", 40),
      create("tmp/letta-background-stale", 40),
      create("workspace/old", 20),
      create("workspace/recent", 5),
      create("workspace/.settings", 60),
    ]);
    const usage = [0.7, 0.5, emergency ? 0.9 : 0.8];
    await cleanSandboxDisk({
      threshold: 0.75,
      root: directory,
      tmp: join(directory, "tmp"),
      usedFraction: async () => usage.shift() ?? 0,
      nowMs,
      onIneffectiveCleanup: () => {},
      isActiveBackgroundDir: (path) =>
        path === join(directory, "tmp/letta-background-live"),
    });
    expect(await readdir(join(directory, ".cache"))).toEqual([]);
    expect((await readdir(join(directory, "downloads"))).sort()).toEqual([
      "old",
      "recent",
    ]);
    expect((await readdir(join(directory, "tmp"))).sort()).toEqual([
      "letta-background-live",
      "letta-code.log.1",
      "letta-desktop-state",
      "recent",
    ]);
    expect((await readdir(join(directory, "workspace"))).sort()).toEqual(
      emergency ? [".settings"] : [".settings", "recent"],
    );
  },
);

test("removes workspace package caches and preserves workspace configuration", async () => {
  const directory = await mkdtemp(
    join(await realpath(tmpdir()), "disk-cleanup-test-"),
  );
  root = directory;
  const workspace = join(directory, "workspace");
  const caches = [
    ".npm/_cacache",
    ".cache/pip",
    ".cache/uv",
    ".cache/bun",
    ".cache/pnpm",
    ".bun/install/cache",
    ".local/share/pnpm/store",
  ];
  const settings = [
    ".letta/config",
    ".gitconfig",
    ".claude/settings.json",
    ".codex/config.toml",
  ];

  for (const entry of [
    ...caches.map((cache) => join(cache, "data")),
    ...settings,
  ]) {
    const path = join(workspace, entry);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "sample");
  }

  await cleanSandboxDisk({
    threshold: 0.75,
    root: directory,
    tmp: join(directory, "tmp"),
    usedFraction: async () => 0.9,
    nowMs: Date.now(),
    onIneffectiveCleanup: () => {},
  });

  for (const cache of caches) {
    await expect(stat(join(workspace, cache))).rejects.toHaveProperty(
      "code",
      "ENOENT",
    );
  }
  for (const entry of settings) {
    expect(await readFile(join(workspace, entry), "utf8")).toBe("sample");
  }
});

test.each([
  { after: 0.74, reports: false },
  { after: 0.75, reports: true },
  { after: 0.89, reports: true },
])(
  "reports only when usage remains at or above threshold after the sweep ($after)",
  async ({ after, reports }) => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), "disk-cleanup-test-"),
    );
    root = directory;
    const onIneffectiveCleanup = mock(() => {});
    const usage = [0.9, after];
    await cleanSandboxDisk({
      threshold: 0.75,
      root: directory,
      tmp: join(directory, "tmp"),
      nowMs: Date.now(),
      usedFraction: async () => usage.shift() ?? 0,
      agentId: "agent-1",
      onIneffectiveCleanup,
    });

    if (reports) {
      expect(onIneffectiveCleanup).toHaveBeenCalledTimes(1);
      expect(onIneffectiveCleanup).toHaveBeenCalledWith({
        usedFraction: after,
        agentId: "agent-1",
      });
    } else {
      expect(onIneffectiveCleanup).not.toHaveBeenCalled();
    }
  },
);

test("disk checks apply opt-in cleanup at the threshold with a non-reentrant cooldown", async () => {
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let cleanups = 0;
  let available = 2;
  const options = {
    env: { [MANAGED_CLOUD_RUNTIME_ENV]: "1" },
    statfsFn: async () => ({ bsize: 1024 ** 3, blocks: 8, bavail: available }),
    cleanupFn: async () => {
      cleanups++;
      started.resolve();
      await pending.promise;
      available = 4;
    },
  };
  await checkDiskSpaceNow("/", options);
  expect(cleanups).toBe(0);
  const enabled = {
    ...options,
    env: { ...options.env, LETTA_DISK_CLEANUP_FRACTION: "0.75" },
  };
  const first = checkDiskSpaceNow("/", { ...enabled, nowMs: 0 });
  await started.promise;
  await checkDiskSpaceNow("/", { ...enabled, nowMs: 300_000 });
  pending.resolve();
  expect(await first).toBeNull();
  available = 2;
  await checkDiskSpaceNow("/", { ...enabled, nowMs: 299_999 });
  expect(cleanups).toBe(1);
  await checkDiskSpaceNow("/", { ...enabled, nowMs: 300_000 });
  expect(cleanups).toBe(2);
});

test("overlapping critical samples deliver the reserve release alert once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "disk-alert-"));
  root = dir;
  let releases = 0;
  const reserve = new DiskReserve(
    join(dir, "reserve"),
    () => {
      releases++;
    },
    4096,
  );
  setDiskReserve(reserve);
  let available = 10;
  const options = {
    env: { [MANAGED_CLOUD_RUNTIME_ENV]: "1" },
    statfsFn: async () => ({ bsize: 1024 ** 3, blocks: 20, bavail: available }),
  };
  await checkDiskSpaceNow(dir, options);
  available = 1;
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const update = reserve.update.bind(reserve);
  const delayed = spyOn(reserve, "update").mockImplementationOnce(
    async (sample) => {
      started.resolve();
      await resume.promise;
      return update(sample);
    },
  );
  const first = checkDiskSpaceNow(dir, options);
  try {
    await started.promise;
    expect(await checkDiskSpaceNow(dir, options)).toBeNull();
    resume.resolve();
    expect(await first).toBeNull();
    expect(releases).toBe(1);
  } finally {
    resume.resolve();
    await first;
    delayed.mockRestore();
  }
});
