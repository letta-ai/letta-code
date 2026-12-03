import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDurableFileLock } from "./durable-lock-async";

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
