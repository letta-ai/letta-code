import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import {
  getDurableProcessStart,
  getOwnProcessStartTime,
  getOwnProcessStartTimeSync,
  getProcessStartTime,
  getProcessStartTimeSync,
  isPidReusedByNonLetta,
  isProcessAlive,
  isProcessGroupAlive,
  isSameProcessRunning,
  isSameProcessRunningSync,
  processIdentityOf,
  resetOwnProcessStartTimeForTests,
} from "./process-liveness";

test("this process is alive and an exited child is not", async () => {
  expect(isProcessAlive(process.pid)).toBe(true);
  const child = Bun.spawn(
    [process.execPath, "-e", "console.log(process.pid)"],
    {
      stdout: "pipe",
    },
  );
  const pid = Number(await new Response(child.stdout).text());
  await child.exited;
  expect(isProcessAlive(pid)).toBe(false);
  expect(isProcessAlive(0)).toBe(false);
  expect(isProcessAlive(-1)).toBe(false);
  expect(isProcessAlive(1.5)).toBe(false);
  expect(isProcessAlive(3_000_000_000)).toBe(false);
});

test("isProcessAlive fails closed on non-ESRCH signal errors", () => {
  const originalKill = process.kill;
  try {
    process.kill = (() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    }) as typeof process.kill;
    expect(isProcessAlive(process.pid)).toBe(true);

    process.kill = (() => {
      throw Object.assign(new Error("unsupported"), { code: "EINVAL" });
    }) as typeof process.kill;
    expect(isProcessAlive(process.pid)).toBe(true);
  } finally {
    process.kill = originalKill;
  }
});

test.skipIf(process.platform === "win32")(
  "isProcessGroupAlive tracks detached process groups and rejects invalid pgids",
  async () => {
    expect(isProcessGroupAlive(0)).toBe(false);
    expect(isProcessGroupAlive(-1)).toBe(false);
    expect(isProcessGroupAlive(1.5)).toBe(false);

    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    const pgid = child.pid;
    expect(pgid).toBeDefined();
    if (!pgid) return;

    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    try {
      expect(isProcessGroupAlive(pgid)).toBe(true);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
      await exited;
    }
    expect(isProcessGroupAlive(pgid)).toBe(false);
  },
);

test("a process start time is readable and stable", async () => {
  const readStartTime = async (
    lookup: typeof getProcessStartTime | typeof getProcessStartTimeSync,
  ) => {
    const attempts = process.platform === "win32" ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const started = await lookup(process.pid);
      if (started !== null) return started;
    }
    return null;
  };
  const first = await readStartTime(getProcessStartTime);
  expect(first).not.toBeNull();
  expect(await readStartTime(getProcessStartTime)).toBe(first);
  expect(await readStartTime(getProcessStartTimeSync)).toBe(first);
  expect(await getProcessStartTime(0)).toBeNull();
  expect(getProcessStartTimeSync(0)).toBeNull();
}, 50_000);

test("the durable start time for this process is readable and stable", async () => {
  const started = await getDurableProcessStart(process.pid);
  expect(started).not.toBeNull();
  expect(await getDurableProcessStart(process.pid)).toBe(started);
  if (process.platform !== "linux") {
    expect(await getOwnProcessStartTime()).toBe(started);
  }
}, 15_000);

test.skipIf(process.platform !== "darwin")(
  "durable start-time lookups for this process launch ps only once",
  async () => {
    const bin = mkdtempSync(join(tmpdir(), "counting-ps-"));
    const originalPath = process.env.PATH;
    try {
      writeFileSync(
        join(bin, "ps"),
        '#!/bin/sh\nprintf "call\\n" >> "$0.calls"\nexec /bin/ps "$@"\n',
        { mode: 0o755 },
      );
      process.env.PATH = originalPath
        ? bin + delimiter + originalPath
        : bin;
      resetOwnProcessStartTimeForTests();

      const started = await getDurableProcessStart(process.pid);
      expect(started).not.toBeNull();
      expect(await getDurableProcessStart(process.pid)).toBe(started);
      expect(readFileSync(join(bin, "ps.calls"), "utf8")).toBe("call\n");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      resetOwnProcessStartTimeForTests();
      rmSync(bin, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(process.platform === "win32")(
  "a hung start-time lookup reports unknown instead of stalling",
  async () => {
    const bin = mkdtempSync(join(tmpdir(), "slow-ps-"));
    writeFileSync(join(bin, "ps"), "#!/bin/sh\nsleep 30\n");
    chmodSync(join(bin, "ps"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    try {
      const startedAt = Date.now();
      expect(await getProcessStartTime(process.pid)).toBeNull();
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      process.env.PATH = originalPath;
      rmSync(bin, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(process.platform === "win32")(
  "a failed own start-time lookup is retried rather than cached",
  async () => {
    resetOwnProcessStartTimeForTests();
    const bin = mkdtempSync(join(tmpdir(), "failing-ps-"));
    writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "ps"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    try {
      expect(await getOwnProcessStartTime()).toBeNull();
      expect(getOwnProcessStartTimeSync()).toBeNull();
    } finally {
      process.env.PATH = originalPath;
      rmSync(bin, { recursive: true, force: true });
    }
    const started = await getOwnProcessStartTime();
    expect(started).not.toBeNull();
    expect(started).toBe(await getProcessStartTime(process.pid));
    expect(await getOwnProcessStartTime()).toBe(started);
    expect(getOwnProcessStartTimeSync()).toBe(started);

    resetOwnProcessStartTimeForTests();
    expect(getOwnProcessStartTimeSync()).toBe(started);
    expect(await getOwnProcessStartTime()).toBe(started);
  },
);

test("a recorded start time distinguishes a reused pid from the original", async () => {
  const started = await getProcessStartTime(process.pid);
  expect(await isSameProcessRunning({ pid: process.pid })).toBe(true);
  expect(isSameProcessRunningSync({ pid: process.pid })).toBe(true);
  expect(
    await isSameProcessRunning({ pid: process.pid, started: started ?? "" }),
  ).toBe(true);
  expect(
    isSameProcessRunningSync({ pid: process.pid, started: started ?? "" }),
  ).toBe(true);
  expect(
    await isSameProcessRunning({ pid: process.pid, started: "1970-01-01" }),
  ).toBe(false);
  expect(
    isSameProcessRunningSync({ pid: process.pid, started: "1970-01-01" }),
  ).toBe(false);
});

test("processIdentityOf extracts pid and non-empty started from untrusted records", () => {
  expect(processIdentityOf(null)).toBeNull();
  expect(processIdentityOf("123")).toBeNull();
  expect(processIdentityOf({ pid: "123" })).toBeNull();
  expect(processIdentityOf({ pid: 42, extra: "ignored" })).toEqual({ pid: 42 });
  expect(processIdentityOf({ pid: 42, started: null })).toEqual({ pid: 42 });
  expect(processIdentityOf({ pid: 42, started: "" })).toEqual({ pid: 42 });
  expect(
    processIdentityOf({ pid: 42, started: "Tue Dec  1 21:00:00 2026" }),
  ).toEqual({ pid: 42, started: "Tue Dec  1 21:00:00 2026" });
});

test("a reused pid is reclaimable only when positively identified as non-letta", () => {
  const reused = (command: string | null, pid = 999_999) =>
    isPidReusedByNonLetta(pid, () => command);
  expect(reused("/usr/libexec/unrelated --flag")).toBe(true);
  expect(reused("node /usr/local/bin/letta server")).toBe(false);
  expect(reused(`${process.execPath} run src/index.ts`)).toBe(false);
  expect(reused(`/elsewhere/${basename(process.execPath)} x.ts`)).toBe(false);
  expect(reused(`/usr/bin/env ${process.argv[1]}`)).toBe(false);
  expect(reused(null)).toBe(false);
  expect(reused("/usr/libexec/unrelated", process.pid)).toBe(false);
});
