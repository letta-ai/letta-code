import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectAvailableShellLauncher } from "./shell-launchers";

test("Windows shell lookup coalesces without sharing arguments and follows quoted semicolon PATH entries, PATHEXT and directory changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-path-"));
  const first = join(root, "first;bin");
  const second = join(root, "second");
  const env = { PATH: `"${first}";${second}`, PATHEXT: ".EXE;.CMD" };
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
    expect(await lookup("new")).toEqual([earlier, "new"]);
    env.PATHEXT = ".EXE";
    expect(await lookup("extension")).toEqual([initial, "extension"]);
    env.PATH = `"${first}"`;
    expect(await lookup("missing")).toEqual(["fallback", "missing"]);
    await rm(earlier);
    env.PATHEXT = ".CMD";
    expect(await lookup("removed")).toEqual(["fallback", "removed"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
