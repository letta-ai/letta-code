import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdProcessDeadline } from "@/test-utils/process-deadline";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import * as processRunner from "@/utils/bounded-process";
import { gatherGitContextSnapshot, getGitContextAsync } from "./git-context";

test("shared Git snapshots reap a stuck process tree while another checkout returns its context", async () => {
  const root = await mkdtemp(join(tmpdir(), "git-context-"));
  const slow = join(root, "slow");
  const healthy = join(root, "healthy");
  await mkdir(slow);
  execFileSync("git", ["init", "-q", "-b", "neighbor", healthy]);
  const connected = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    socket.on("close", () => disconnected.resolve());
    connected.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const helper = `require("node:net").connect(${port}, "127.0.0.1"); setInterval(() => {}, 60_000);`;
  const run = processRunner.execBounded;
  let slowCalls = 0;
  const fault = spyOn(processRunner, "execBounded").mockImplementation(
    (command, args, options) => {
      if (options.cwd !== slow) return run(command, args, options);
      slowCalls++;
      return run(
        process.execPath,
        [
          "-e",
          `
      require("node:fs").writeFileSync("git.pid", String(process.pid));
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], {stdio: "inherit", windowsHide: true});
    `,
        ],
        options,
      );
    },
  );
  const timeoutMs = 60_001;
  const deadline = holdProcessDeadline(timeoutMs);
  let finished = false;
  const pending = Promise.all(
    Array.from({ length: 8 }, () =>
      gatherGitContextSnapshot({ cwd: slow, timeoutMs }),
    ),
  ).finally(() => {
    finished = true;
  });
  try {
    await Promise.race([connected.promise, pending]);
    const pid = Number(await readFile(join(slow, "git.pid"), "utf8"));
    const neighbor = await gatherGitContextSnapshot({ cwd: healthy });
    expect(neighbor.branch).toBe("neighbor");
    expect(neighbor.isGitRepo).toBe(true);
    expect(finished).toBe(false);
    deadline.expire();
    expect((await pending).every((snapshot) => !snapshot.isGitRepo)).toBe(true);
    expect(slowCalls).toBe(1);
    expect(() => process.kill(pid, 0)).toThrow();
    await disconnected.promise;
  } finally {
    deadline.restore();
    fault.mockRestore();
    await pending;
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("project snapshots read changes without running repository commands", async () => {
  const { dir, git, cleanup } = createTempGitRepo();
  try {
    await writeFile(join(dir, "tracked"), "before\n");
    git("add", "tracked");
    git("commit", "-qm", "initial");
    git("branch", "other");
    await writeFile(join(dir, "tracked"), "after!\n");
    await utimes(join(dir, "tracked"), 1, 1);
    await writeFile(
      join(dir, ".git", "info", "attributes"),
      "tracked filter=custom\n",
    );
    git("config", "core.fsmonitor", "echo ran >.git/monitor-ran; :");
    git("config", "filter.custom.clean", "echo ran >.git/filter-ran; cat");

    const snapshot = await gatherGitContextSnapshot({ cwd: dir });
    expect(snapshot.branch).toBe("main");
    expect(snapshot.status).toContain("M tracked");
    expect(snapshot.recentCommits).toContain("initial");
    expect(snapshot.gitUser).toContain("Letta Test");
    expect(await getGitContextAsync(dir)).toEqual({
      branch: "main",
      recent_branches: ["other"],
    });
    expect(existsSync(join(dir, ".git", "monitor-ran"))).toBe(false);
    expect(existsSync(join(dir, ".git", "filter-ran"))).toBe(false);
  } finally {
    cleanup();
  }
});
