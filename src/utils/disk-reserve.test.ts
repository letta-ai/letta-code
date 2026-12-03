import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as processRunner from "@/utils/bounded-process";
import {
  DiskReserve,
  setDiskReserve,
  withDiskReserveRetry,
} from "./disk-reserve";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disk-reserve-"));
});

function sample(availableGiB = 10) {
  return {
    path: root,
    totalBytes: 20 * 1024 ** 3,
    availableBytes: availableGiB * 1024 ** 3,
  };
}

afterEach(() => {
  setDiskReserve(null);
  rmSync(root, { recursive: true, force: true });
});

test("allocates real blocks and releases once even if notification fails", async () => {
  let notifications = 0;
  const path = join(root, "reserve");
  const reserve = new DiskReserve(
    path,
    () => {
      notifications++;
      throw new Error("offline");
    },
    4096,
  );
  await reserve.update({
    path: tmpdir(),
    totalBytes: 20 * 1024 ** 3,
    availableBytes: 10 * 1024 ** 3,
  });
  expect(statSync(path).size).toBe(4096);
  if (process.platform !== "win32")
    expect(statSync(path).blocks * 512).toBeGreaterThanOrEqual(4096);
  expect(reserve.release(tmpdir())).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(reserve.release(tmpdir())).toBe(false);
  expect(notifications).toBe(1);
});

test("outside managed Cloud an ENOSPC is propagated without releasing", () => {
  const old = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  process.env.LETTA_MANAGED_CLOUD_RUNTIME = "0";
  try {
    const error = Object.assign(new Error("full"), { code: "ENOSPC" });
    let attempts = 0;
    expect(() =>
      withDiskReserveRetry(root, () => {
        attempts++;
        throw error;
      }),
    ).toThrow(error);
    expect(attempts).toBe(1);
  } finally {
    if (old === undefined) delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    else process.env.LETTA_MANAGED_CLOUD_RUNTIME = old;
  }
});

test("concurrent cold samples publish one physically allocated reserve while timers run", async () => {
  const path = join(root, "reserve");
  const bytes = 32 * 1024 ** 2;
  const reserve = new DiskReserve(path, () => {}, bytes);
  const opens = spyOn(fs, "open");
  let ticks = 0;
  let maxDelay = 0;
  let previous = performance.now();
  const probe = () => {
    const now = performance.now();
    maxDelay = Math.max(maxDelay, now - previous - 1);
    previous = now;
    ticks++;
  };
  const timer = setInterval(probe, 1);
  try {
    await Promise.all(
      Array.from({ length: 16 }, () => reserve.update(sample())),
    );
    probe();
    expect(ticks).toBeGreaterThan(1);
    expect(maxDelay).toBeLessThan(10);
    expect(opens.mock.calls.filter(([, flags]) => flags === "wx")).toHaveLength(
      1,
    );
    const info = await fs.stat(path);
    expect(info.dev).toBe((await fs.stat(root)).dev);
    expect(info.size).toBe(bytes);
    if (process.platform !== "win32")
      expect(info.blocks * 512).toBeGreaterThanOrEqual(bytes);
    expect(await fs.readdir(root)).toEqual(["reserve"]);
  } finally {
    clearInterval(timer);
    opens.mockRestore();
  }
});

test("ENOSPC during a chunk reclaims the partial reserve before retry and a healthy sample re-arms it", async () => {
  const path = join(root, "reserve");
  let notifications = 0;
  const reserve = new DiskReserve(
    path,
    () => {
      notifications++;
    },
    8 * 1024 ** 2,
  );
  setDiskReserve(reserve);
  const originalEnv = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const run = processRunner.execBounded;
  const fallback = spyOn(processRunner, "execBounded").mockImplementation(
    (command, args, options) => {
      if (command === "fallocate")
        return Promise.reject(new Error("fallocate unavailable"));
      return run(command, args, options);
    },
  );
  const originalOpen = fs.open;
  const opens = spyOn(fs, "open").mockImplementation(async (...args) => {
    const file = await originalOpen(...args);
    if (args[1] === "wx") {
      const write = file.write;
      spyOn(file, "write").mockImplementation(async (...args: unknown[]) => {
        const result = await Reflect.apply(write, file, args);
        started.resolve();
        await resume.promise;
        return result;
      });
    }
    return file;
  });
  const creation = reserve.update(sample());
  try {
    await started.promise;
    expect(existsSync(path)).toBe(false);
    let attempts = 0;
    withDiskReserveRetry(join(root, "missing", "write"), () => {
      if (++attempts === 1)
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      expect(notifications).toBe(1);
      expect(existsSync(`${path}.pending`)).toBe(false);
    });
    expect(attempts).toBe(2);
    resume.resolve();
    await creation;
    expect(await fs.readdir(root)).toEqual([]);
    await reserve.update(sample(2));
    expect(existsSync(path)).toBe(false);
    await reserve.update(sample());
    expect(statSync(path).size).toBe(8 * 1024 ** 2);
    expect(await reserve.update(sample(1))).toBe(true);
    expect(await fs.readdir(root)).toEqual([]);
    expect(notifications).toBe(2);
  } finally {
    resume.resolve();
    await creation;
    opens.mockRestore();
    fallback.mockRestore();
    if (originalEnv === undefined)
      delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    else process.env.LETTA_MANAGED_CLOUD_RUNTIME = originalEnv;
  }
});

test("a failed flush leaves no partial reserve and honors both free-space floors on re-arm", async () => {
  const path = join(root, "reserve");
  const reserve = new DiskReserve(path, () => {}, 4096);
  const open = fs.open;
  const fail = spyOn(fs, "open").mockImplementation(async (...args) => {
    const file = await open(...args);
    if (args[1] === "wx")
      spyOn(file, "sync").mockRejectedValue(
        Object.assign(new Error("full"), { code: "ENOSPC" }),
      );
    return file;
  });
  try {
    await reserve.update(sample());
    expect(await fs.readdir(root)).toEqual([]);
  } finally {
    fail.mockRestore();
  }
  await reserve.update({ ...sample(1), totalBytes: 3 * 1024 ** 3 });
  await reserve.update({ ...sample(2), availableBytes: 2 * 1024 ** 3 + 4096 });
  expect(existsSync(path)).toBe(false);
  await reserve.update(sample());
  expect(await reserve.update(sample(1.2))).toBe(false);
  expect(statSync(path).size).toBe(4096);
});

test("a critical sample reclaims a partial allocation held open by another creator", async () => {
  const path = join(root, "reserve");
  const reserve = new DiskReserve(path, () => {}, 4096);
  const file = await fs.open(`${path}.pending`, "wx");
  try {
    await file.writeFile(Buffer.alloc(4096, 1));
    expect(await reserve.update(sample(1))).toBe(true);
    expect((await file.stat()).size).toBe(0);
    expect(await reserve.update(sample(1))).toBe(false);
  } finally {
    await file.close();
  }
  expect(await fs.readdir(root)).toEqual([]);
});

test("shared blocks require a fresh reserve before a release can reclaim space", async () => {
  const original = join(root, "original");
  const path = join(root, "reserve");
  const reserve = new DiskReserve(path, () => {}, 4096);
  await fs.writeFile(original, Buffer.alloc(4096, 1));
  await fs.link(original, path);
  expect(reserve.release(root)).toBe(false);
  expect(await reserve.update(sample(1))).toBe(false);
  await reserve.update(sample());
  expect((await fs.lstat(path)).nlink).toBe(1);
  expect(await reserve.update(sample(1))).toBe(true);
  expect((await fs.stat(original)).size).toBe(4096);
});

test.skipIf(
  !existsSync("/dev/shm") ||
    statSync("/dev/shm").dev === statSync(tmpdir()).dev,
)("another device cannot create or release the reserve", async () => {
  const path = join(root, "reserve");
  const reserve = new DiskReserve(path, () => {}, 4096);
  const foreign = { ...sample(), path: "/dev/shm" };
  await reserve.update(foreign);
  expect(existsSync(path)).toBe(false);
  await reserve.update(sample());
  expect(reserve.release(foreign.path)).toBe(false);
  expect(await reserve.update({ ...foreign, availableBytes: 0 })).toBe(false);
  expect(statSync(path).size).toBe(4096);
});
