import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDurableFileLock, publishFile } from "./durable-lock-async";

test("an EBUSY cleaning a private candidate leaves a releasable canonical lock", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "durable-owner-"));
  const path = join(dir, "records");
  const original = fs.rm;
  let injected = false;
  const cleanup = spyOn(fs, "rm").mockImplementation(async (file, opts) => {
    if (!injected && String(file).startsWith(`${path}.lock.candidate-`)) {
      injected = true;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return original(file, opts);
  });
  try {
    const release = await acquireDurableFileLock(path);
    expect(injected).toBe(true);
    expect(await fs.readdir(`${path}.lock`)).toHaveLength(1);
    await release();
    const successor = await acquireDurableFileLock(path);
    await successor();
  } finally {
    cleanup.mockRestore();
    await original(dir, { recursive: true, force: true });
  }
});

describe("atomic file replacement", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), "durable-publish-"));
    path = join(dir, "records");
    await fs.writeFile(path, "original");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function sharingError(code: string) {
    return Object.assign(new Error("File is in use"), { code });
  }

  test("Windows sharing violations leave the old generation visible until rename succeeds", async () => {
    const renameFile = mock(fs.rename)
      .mockRejectedValueOnce(sharingError("EPERM"))
      .mockRejectedValueOnce(sharingError("EBUSY"))
      .mockRejectedValueOnce(sharingError("EACCES"));
    const observed: string[] = [];
    await publishFile(
      path,
      "replacement",
      0o600,
      {
        directory: dir,
        async assertOwner() {
          observed.push(await fs.readFile(path, "utf8"));
        },
      },
      { platform: "win32", renameFile },
    );
    expect(observed).toEqual(Array(4).fill("original"));
    expect(await fs.readFile(path, "utf8")).toBe("replacement");
  });

  test("ownership loss during retry prevents replacement and cleans up the staged file", async () => {
    const lost = new Error("Cron lock ownership changed");
    const assertOwner = mock(async (): Promise<void> => {
      throw lost;
    }).mockResolvedValueOnce(undefined);
    const renameFile = mock(fs.rename).mockRejectedValueOnce(
      sharingError("EPERM"),
    );
    const removeFile = mock(fs.rm).mockRejectedValueOnce(sharingError("EBUSY"));
    await expect(
      publishFile(
        path,
        "stale",
        0o600,
        { directory: dir, assertOwner },
        { platform: "win32", renameFile, removeFile },
      ),
    ).rejects.toBe(lost);
    expect(renameFile).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path, "utf8")).toBe("original");
    expect(await fs.readdir(dir)).toEqual(["records"]);
  });

  test.each(["win32", "linux"] as const)(
    "a persistent EACCES on %s reports the rename error and preserves the destination",
    async (platform) => {
      const denied = sharingError("EACCES");
      const renameFile = mock(fs.rename).mockRejectedValue(denied);
      await expect(
        publishFile(path, "unpublished", 0o600, undefined, {
          platform,
          renameFile,
        }),
      ).rejects.toBe(denied);
      expect(renameFile).toHaveBeenCalledTimes(platform === "win32" ? 10 : 1);
      expect(await fs.readFile(path, "utf8")).toBe("original");
      expect(await fs.readdir(dir)).toEqual(["records"]);
    },
  );
});

test("a contender sees a complete owner when a stale lock is replaced", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "durable-reap-"));
  const path = join(dir, "records");
  const lock = `${path}.lock`;
  const owner = { pid: 2_000_000_000, token: "dead", processStart: null };
  await fs.mkdir(lock);
  await fs.writeFile(
    join(lock, `${owner.pid}-${owner.token}.json`),
    JSON.stringify(owner),
  );
  let release: (() => Promise<void>) | undefined;
  const published = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rename = fs.rename;
  const publication = spyOn(fs, "rename").mockImplementation(
    async (from, to) => {
      await rename(from, to);
      if (to === lock) {
        published.resolve();
        await resume.promise;
      }
    },
  );
  const acquisition = acquireDurableFileLock(path);
  try {
    await Promise.race([published.promise, acquisition]);
    const [file] = await fs.readdir(lock);
    expect(file).toMatch(new RegExp(`^${process.pid}-.*\\.json$`));
    expect(
      JSON.parse(await fs.readFile(join(lock, file ?? ""), "utf8")).pid,
    ).toBe(process.pid);
    await expect(acquireDurableFileLock(path, 20)).rejects.toThrow("Timed out");
    expect(publication).toHaveBeenCalled();
  } finally {
    resume.resolve();
    publication.mockRestore();
    release = await acquisition;
    await release();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
