import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectAvailableShellLauncher } from "./shell-launchers";

test("Windows shell lookup coalesces without sharing arguments and follows quoted semicolon PATH entries, PATHEXT and directory changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-path-"));
  const first = join(root, "first;bin");
  const second = join(root, "second");
  const extensions = ".EXE;.CMD";
  const env = { PATH: `"${first}";${second}`, PATHEXT: extensions };
  const lookup = (arg: string) =>
    selectAvailableShellLauncher(
      [
        ["shell", arg],
        ["fallback", arg],
      ],
      env,
      "win32",
    );
  try {
    await Promise.all([mkdir(first), mkdir(second)]);
    const initial = join(second, "shell.EXE");
    await writeFile(initial, "");
    await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const arg = String(i);
        expect(await lookup(arg)).toEqual([initial, arg]);
      }),
    );
    const earlier = join(first, "shell.CMD");
    await writeFile(earlier, "");
    const addedAt = new Date("2020-01-01T00:00:00Z");
    await utimes(first, addedAt, addedAt);
    expect(await lookup("new")).toEqual([earlier, "new"]);
    env.PATHEXT = ".EXE";
    expect(await lookup("extension")).toEqual([initial, "extension"]);
    env.PATH = `"${first}"`;
    expect(await lookup("missing")).toEqual(["fallback", "missing"]);
    await rm(earlier);
    const removedAt = new Date("2020-01-02T00:00:00Z");
    await utimes(first, removedAt, removedAt);
    env.PATHEXT = extensions;
    expect(await lookup("removed")).toEqual(["fallback", "removed"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
