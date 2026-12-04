import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import { stageClaudeRepositorySkills } from "./claude-repository-skills";

test("stages repository and memory roots even when their directory names match", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "claude-skill-roots-"));
  try {
    const repo = join(scratch, "repo", ".agents", "skills");
    const memory = join(scratch, "agent", "memory", "skills");
    await Promise.all(
      [repo, memory].map((root) => mkdir(root, { recursive: true })),
    );
    const shared = getSharedBuiltinSkillsDir();
    const staged = await stageClaudeRepositorySkills([
      shared,
      repo,
      join(scratch, "repo", ".skills"),
      memory,
    ]);
    try {
      expect(
        await Promise.all(
          staged.directories.map((dir) =>
            realpath(join(dir, ".claude", "skills")),
          ),
        ),
      ).toEqual(
        await Promise.all([shared, repo, memory].map((root) => realpath(root))),
      );
    } finally {
      await staged.cleanup();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
