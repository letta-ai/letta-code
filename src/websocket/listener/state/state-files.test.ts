import { expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFile } from "@/websocket/listener/state/state-files";

test("Windows retries sharing violations without unpublishing the previous file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "journal-rename-"));
  const source = join(dir, "staged");
  const target = join(dir, "published");
  try {
    await writeFile(source, "new");
    await writeFile(target, "old");
    const codes = ["EPERM", "EBUSY", "EACCES"];
    const move = mock(async (from: string, to: string) => {
      expect(await readFile(to, "utf8")).toBe("old");
      const code = codes.shift();
      if (code) throw Object.assign(new Error("locked"), { code });
      await rename(from, to);
    });
    await replaceFile(source, target, "win32", move);
    expect(move).toHaveBeenCalledTimes(4);
    expect(await readFile(target, "utf8")).toBe("new");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent Windows locks preserve both files and unrelated errors propagate immediately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "journal-locked-"));
  const source = join(dir, "staged");
  const target = join(dir, "published");
  try {
    await writeFile(source, "new");
    await writeFile(target, "old");
    for (const [platform, code] of [
      ["win32", "EBUSY"],
      ["win32", "ENOSPC"],
      ["linux", "EPERM"],
    ] as const) {
      const error = Object.assign(new Error(code), { code });
      const move = mock(() => Promise.reject(error));
      await expect(replaceFile(source, target, platform, move)).rejects.toBe(
        error,
      );
      if (code === "EBUSY") expect(move.mock.calls.length).toBeGreaterThan(1);
      else expect(move).toHaveBeenCalledTimes(1);
      expect(await readFile(source, "utf8")).toBe("new");
      expect(await readFile(target, "utf8")).toBe("old");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
