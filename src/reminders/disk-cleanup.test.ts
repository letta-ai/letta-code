import { afterEach, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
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
