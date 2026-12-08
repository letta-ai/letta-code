import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForCloudRepositoryClones } from "./cloud-repository-wait";

let lockDirectory: string;

beforeEach(async () => {
  lockDirectory = await mkdtemp(join(tmpdir(), "repository-wait-"));
});

afterEach(async () => {
  await rm(lockDirectory, { recursive: true, force: true });
});

test("ignores absent lock directories and unsafe repository names", async () => {
  await writeFile(join(lockDirectory, "two..dots.pending"), "");
  await writeFile(join(lockDirectory, "project.pending"), "");
  await waitForCloudRepositoryClones(["project"], {
    lockDirectory: join(lockDirectory, "missing"),
  });
  await waitForCloudRepositoryClones(["two..dots", "../project", "./project"], {
    lockDirectory,
  });
});

test("returns when a pending marker outlives the wait deadline", async () => {
  const marker = join(lockDirectory, "project.pending");
  await writeFile(marker, "");
  await waitForCloudRepositoryClones(["project"], {
    lockDirectory,
    timeoutMs: 0,
  });
  expect(await Bun.file(marker).exists()).toBe(true);
});

test("propagates cancellation while waiting for a pending clone", async () => {
  await writeFile(join(lockDirectory, "project.pending"), "");
  const controller = new AbortController();
  const clone = waitForCloudRepositoryClones(["project"], {
    lockDirectory,
    signal: controller.signal,
  });
  const reason = new Error("Worker stopped");
  controller.abort(reason);
  await expect(clone).rejects.toBe(reason);
});

test.skipIf(process.platform !== "linux")(
  "waits for the clone lock to release after the pending marker is removed",
  async () => {
    const lock = join(lockDirectory, "project.lock");
    const marker = join(lockDirectory, "project.pending");
    const ready = join(lockDirectory, "project-ready");
    await writeFile(marker, "");
    const holder = spawn("flock", [
      "--no-fork",
      lock,
      "sh",
      "-c",
      'rm "$1"; printf "locked\\n"; read -r release; : > "$2"',
      "sh",
      marker,
      ready,
    ]);
    const exited = once(holder, "exit");
    try {
      await once(holder.stdout, "data");
      const clone = waitForCloudRepositoryClones(["project"], {
        lockDirectory,
      }).then(async () => {
        expect(await Bun.file(ready).exists()).toBe(true);
      });
      holder.stdin.end("release\n");
      await clone;
    } finally {
      holder.kill();
      await exited;
    }
  },
);
