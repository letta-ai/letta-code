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
  getProcessStartTime,
  isPidReusedByNonLetta,
  isProcessAlive,
  isProcessGroupAlive,
  isSameProcessRunning,
  isSameProcessRunningSync,
  resetOwnProcessStartTimeForTests,
} from "./process-liveness";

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
      process.env.PATH = originalPath ? bin + delimiter + originalPath : bin;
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
