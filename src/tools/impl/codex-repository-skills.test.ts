import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCodexRepositorySkills } from "./codex-repository-skills";

test("registers missing skill roots and refreshes once when they appear", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codex-late-repo-"));
  try {
    const repo = join(scratch, "repo");
    const target = join(repo, ".agents", "skills");
    const registered: string[][] = [];
    const registration = await registerCodexRepositorySkills(
      [target],
      async (paths) => {
        registered.push(paths);
      },
    );
    expect(registered).toEqual([[target]]);
    await registration?.refresh();
    await mkdir(repo);
    await registration?.refresh();
    expect(registered).toEqual([[target]]);
    await mkdir(target, { recursive: true });
    await registration?.refresh();
    await registration?.refresh();
    expect(registered).toEqual([[target], [target]]);
    registration?.stop();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("stopping registration prevents polling and explicit refresh", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codex-stopped-skills-"));
  try {
    const target = join(scratch, "skills");
    let calls = 0;
    const registration = await registerCodexRepositorySkills(
      [target],
      async () => {
        calls++;
      },
      5,
    );
    await registration?.refresh();
    registration?.stop();
    await mkdir(target);
    await registration?.refresh();
    await Bun.sleep(30);
    expect(calls).toBe(1);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
