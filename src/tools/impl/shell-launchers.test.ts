import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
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

test("Windows shell lookup does not cache a miss when a new launcher can share the directory timestamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shell-path-"));
  const launcher = join(dir, "shell.CMD");
  const lookup = () =>
    selectAvailableShellLauncher(
      [["shell", "-c"]],
      { PATH: dir, PATHEXT: ".CMD" },
      "win32",
    );
  const info = await fs.stat(dir, { bigint: true });
  const modifiedAt = Number(info.ctimeMs);
  const directoryStat = spyOn(fs, "stat")
    .mockResolvedValueOnce(info)
    .mockResolvedValueOnce(info);
  const clock = spyOn(Date, "now").mockReturnValue(modifiedAt);
  try {
    expect(await lookup()).toEqual(["shell", "-c"]);
    await writeFile(launcher, "");
    clock.mockReturnValue(modifiedAt + 5_000);
    expect(await lookup()).toEqual([launcher, "-c"]);
  } finally {
    clock.mockRestore();
    directoryStat.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
