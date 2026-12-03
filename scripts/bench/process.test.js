import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTrace } from "./process.js";

test("attributes measured flushes to the listener thread group and excludes setup", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-trace-"));
  const prefix = join(root, "trace");
  try {
    await Promise.all(
      Object.entries({
        100: [
          "1.0 fsync(5) = 0",
          "1.1 clone3({flags=CLONE_THREAD|CLONE_VM}, 88) = 102",
          "1.2 clone(child_stack=NULL, flags=SIGCHLD) = 101",
          "2.2 fdatasync(6) = 0",
        ],
        102: ["2.3 fsync(9) = 0"],
        101: ["2.4 fsync(12) = 0", "3.2 fsync(12) = 0"],
      }).map(([tid, lines]) => writeFile(`${prefix}.${tid}`, lines.join("\n"))),
    );
    const { groups } = await readTrace(root, prefix, 100, 2000, 3000);
    expect(groups).toEqual({
      main: { fsync: 0, fdatasync: 1 },
      workers: { fsync: 1, fdatasync: 0 },
      children: { fsync: 1, fdatasync: 0 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
