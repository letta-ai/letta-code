import { expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import * as processRunner from "@/utils/bounded-process";
import { memoryEditTimes } from "./memory-last-edited";

test("reaps a history reader once every listed child has a timestamp", async () => {
  const repo = createTempGitRepo();
  const name = "café.md";
  const run = processRunner.execBounded;
  const log = spyOn(processRunner, "execBounded").mockImplementation(
    (command, args, options) => {
      if (options.cwd !== repo.dir || args[0] !== "log")
        return run(command, args, options);
      return run(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(".git/reader.pid", String(process.pid));
         require("node:child_process").spawn("git", process.argv.slice(1), {stdio: "inherit", windowsHide: true});
         setInterval(() => {}, 60000);`,
          "--",
          ...args,
        ],
        options,
      );
    },
  );
  try {
    await writeFile(join(repo.dir, name), "note");
    repo.git("add", ".");
    repo.git("commit", "-qm", "add note");
    const time = Number(repo.git("log", "-1", "--format=%ct")) * 1000;
    const edited = await memoryEditTimes(
      repo.dir,
      new Set([name]),
      AbortSignal.timeout(3000),
    );
    expect(edited).toEqual(new Map([[name, time]]));
    const pid = Number(
      await readFile(join(repo.dir, ".git", "reader.pid"), "utf8"),
    );
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    log.mockRestore();
    repo.cleanup();
  }
});
