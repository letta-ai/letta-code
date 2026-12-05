import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initGitRepo } from "@/test-utils/temp-git-repo";
import { startCheckout, waitForToolCheckouts } from "./checkout-readiness";
import { withRepositoryCheckout } from "./repository-checkout";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function git(args: string[]): Promise<void> {
  const child = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  if (await child.exited) throw new Error(stderr);
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "letta-checkout-real-"));
  directories.push(directory);
  const source = join(directory, "source");
  await mkdir(source, { recursive: true });
  const repo = initGitRepo(source);
  await writeFile(join(source, ".gitattributes"), "memory.txt text eol=lf\n");
  await writeFile(join(source, "memory.txt"), "complete memory\n");
  repo.git("add", ".gitattributes", "memory.txt");
  repo.git("commit", "-m", "fixture");
  return {
    directory,
    source,
    target: join(directory, "archive"),
    agent: `agent-${directory}`,
  };
}

test("failed setup never exposes a clone and a later attempt succeeds", async () => {
  const { source, target } = await fixture();
  await expect(
    withRepositoryCheckout(target, async (staging) => {
      await git(["clone", source, staging]);
      throw new Error("setup failed");
    }),
  ).rejects.toThrow("setup failed");
  expect(existsSync(target)).toBe(false);
  await withRepositoryCheckout(target, (staging) =>
    git(["clone", source, staging]),
  );
  expect(await readFile(join(target, "memory.txt"), "utf8")).toBe(
    "complete memory\n",
  );
});

test("concurrent publishers serialize and preserve the completed checkout", async () => {
  const { source, target } = await fixture();
  let clones = 0;
  const work = (staging: string, fresh: boolean) => {
    if (!fresh) return Promise.resolve();
    clones++;
    return git(["clone", source, staging]);
  };
  await Promise.all([
    withRepositoryCheckout(target, work),
    withRepositoryCheckout(target, work),
  ]);
  expect(clones).toBe(1);
  expect(await readFile(join(target, "memory.txt"), "utf8")).toBe(
    "complete memory\n",
  );
});

test("a failed pull leaves the existing checkout accessible for repair", async () => {
  const { source, target, agent } = await fixture();
  await git(["clone", source, target]);
  await writeFile(join(target, "memory.txt"), "local edit\n");
  await writeFile(join(source, "memory.txt"), "upstream edit\n");
  await git(["-C", source, "add", "memory.txt"]);
  await git([
    "-C",
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "upstream edit",
  ]);
  let attempts = 0;
  const sync = () =>
    withRepositoryCheckout(target, async (directory) => {
      attempts++;
      await git(["-C", directory, "pull", "--ff-only"]);
    });
  await expect(startCheckout(agent, target, sync)).rejects.toThrow();
  await waitForToolCheckouts(
    agent,
    "Read",
    { file_path: join(target, "memory.txt") },
    target,
  );
  await waitForToolCheckouts(agent, "Bash", { command: "git diff" }, target);
  await git(["-C", target, "diff"]);
  expect(attempts).toBe(1);
  expect(await readFile(join(target, "memory.txt"), "utf8")).toBe(
    "local edit\n",
  );
});
