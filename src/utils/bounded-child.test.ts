import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBoundedChildRunner, runBoundedChild } from "./bounded-child";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bounded-child-"));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Child did not reach barrier");
    await delay(10);
  }
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

test("aborting a child reaps its process tree before releasing the caller", async () => {
  const signal = new AbortController();
  const file = join(root, "pids");
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "inherit" });
    writeFileSync(process.argv[1], [process.pid, child.pid].join(" "));
    setInterval(() => {}, 10000);
  `;
  const running = runBoundedChild(process.execPath, ["-e", script, file], {
    timeoutMs: 45_000,
    signal: signal.signal,
  });
  const stopped = running.catch((error) => error);
  await until(async () => (await readdir(root)).includes("pids"));
  const [parent, child] = (await readFile(file, "utf8")).split(" ").map(Number);
  signal.abort();
  expect((await stopped).name).toBe("AbortError");
  if (!parent || !child) throw new Error("Missing child PIDs");
  expect(gone(parent)).toBe(true);
  await until(async () => gone(child));
}, 60_000);

test.each(["timeout", "overflow"] as const)(
  "%s reaps the ready child before rejecting",
  async (cause) => {
    const file = join(root, "pid");
    const script = `
    process.on("SIGTERM", () => {});
    require("node:fs").writeFileSync(process.argv[1], String(process.pid));
    if (process.argv[2] === "overflow") process.stdout.write(Buffer.alloc(65536));
    setInterval(() => {}, 10000);`;
    const watchdog = AbortSignal.timeout(45_000);
    const deadline = new AbortController();
    const timer =
      cause === "timeout"
        ? spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
        : undefined;
    const stopped = runBoundedChild(
      process.execPath,
      ["-e", script, file, cause],
      {
        timeoutMs: 45_000,
        signal: watchdog,
        maxBuffer: 100,
      },
    ).catch((error: Error) => error);
    timer?.mockRestore();
    try {
      await until(
        async () => Number(await readFile(file, "utf8").catch(() => "")) > 0,
      );
      if (cause === "timeout") {
        const timeout = AbortSignal.timeout(1);
        timeout.addEventListener(
          "abort",
          () => deadline.abort(timeout.reason),
          { once: true },
        );
        expect(await stopped).toMatchObject({ name: "TimeoutError" });
      } else {
        expect(await stopped).toMatchObject({
          message: expect.stringContaining("output limit"),
        });
      }
      expect(gone(Number(await readFile(file, "utf8")))).toBe(true);
    } finally {
      deadline.abort();
      await stopped;
    }
  },
  60_000,
);

test("queued cancellation and timeout never spawn, and a released slot is reusable", async () => {
  const script = `const fs = require("node:fs");
    fs.writeFileSync(process.argv[1], String(process.pid));
    const timer = setInterval(() => {
      if (fs.existsSync(process.argv[2])) clearInterval(timer);
    }, 10);`;
  const gate = join(root, "release");
  const running = Array.from({ length: 4 }, (_, i) =>
    runBoundedChild(
      process.execPath,
      ["-e", script, join(root, String(i)), gate],
      { timeoutMs: 45_000 },
    ),
  );
  try {
    await until(async () => (await readdir(root)).length === 4);
    const controller = new AbortController();
    const queued = runBoundedChild(
      process.execPath,
      ["-e", script, join(root, "queued"), gate],
      {
        signal: controller.signal,
        timeoutMs: 5000,
      },
    );
    controller.abort();
    await expect(queued).rejects.toThrow();
    await expect(
      runBoundedChild(
        process.execPath,
        ["-e", script, join(root, "expired"), gate],
        {
          timeoutMs: 50,
        },
      ),
    ).rejects.toThrow();
  } finally {
    await writeFile(gate, "");
    await Promise.all(running);
  }
  expect(await readdir(root)).toHaveLength(5);
  expect(
    (
      await runBoundedChild(process.execPath, ["--version"], {
        timeoutMs: 2000,
      })
    ).length,
  ).toBeGreaterThan(0);
}, 60_000);

test.skipIf(process.platform === "win32")(
  "a timed-out child releases its slot while a detached descendant holds the pipes",
  async () => {
    const run = createBoundedChildRunner(1);
    const file = join(root, "descendant");
    const script = `
      const descendant = require("node:child_process").spawn(
        process.execPath, ["-e", "setTimeout(() => {}, 30000)"],
        { detached: true, stdio: "inherit" }
      );
      require("node:fs").writeFileSync(process.argv[1], String(descendant.pid));
      setInterval(() => {}, 10000);
    `;
    const stopped = run(process.execPath, ["-e", script, file], {
      timeoutMs: 1000,
    }).catch((error: Error) => error);
    try {
      const next = await run(process.execPath, ["--version"], {
        timeoutMs: 5000,
      });
      expect(next.toString().trim()).not.toBe("");
      expect(await stopped).toMatchObject({ name: "TimeoutError" });
      expect(gone(Number(await readFile(file, "utf8")))).toBe(false);
    } finally {
      const pid = Number(await readFile(file, "utf8").catch(() => ""));
      if (pid && !gone(pid)) process.kill(pid, "SIGKILL");
      await stopped;
    }
  },
  10_000,
);
