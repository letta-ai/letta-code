import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runBoundedChild } from "./bounded-child";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bounded-child-"));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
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
    timeoutMs: 10000,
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
}, 12000);

test("timeout and output overflow both reap the child before rejecting", async () => {
  for (const flood of [false, true]) {
    const script = `require("node:fs").writeFileSync(process.argv[1], String(process.pid));
      process.on("SIGTERM", () => {});
      if (${flood}) process.stdout.write(Buffer.alloc(65536));
      setInterval(() => {}, 10000);`;
    const file = join(root, String(flood));
    await expect(
      runBoundedChild(process.execPath, ["-e", script, file], {
        timeoutMs: flood ? 5000 : 500,
        maxBuffer: 100,
      }),
    ).rejects.toThrow(flood ? /output limit/ : /time/i);
    expect(gone(Number(await readFile(file, "utf8")))).toBe(true);
  }
});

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
      { timeoutMs: 10000 },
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
}, 12000);
