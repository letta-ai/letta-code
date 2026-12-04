import { expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import * as processRunner from "@/utils/bounded-process";
import { compileLocalSystemPrompt } from "./system-prompt-compilation";

test("a prompt reads one committed revision while its memory checkout advances", async () => {
  const repo = createTempGitRepo();
  const file = join(repo.dir, "MEMORY.md");
  const run = processRunner.execBounded;
  const advance = spyOn(processRunner, "execBounded").mockImplementation(
    async (command, args, options) => {
      const result = await run(command, args, options);
      if (options.cwd === repo.dir && args.includes("rev-parse")) {
        await writeFile(file, "# Replacement index\n");
        repo.git("commit", "-qam", "replace index");
      }
      return result;
    },
  );
  try {
    await writeFile(file, "# Original index\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "original index");
    const revision = repo.git("rev-parse", "HEAD");
    const compiled = await compileLocalSystemPrompt({
      memoryDir: repo.dir,
      conversationId: "conversation",
      agent: {
        id: "agent",
        name: "test",
        system: "{CORE_MEMORY}",
        tags: [],
        model: "",
        model_settings: {},
      },
    });
    expect(compiled.memfsRevision).toBe(revision);
    expect(compiled.coreMemory).toContain("Original index");
    expect(compiled.coreMemory).not.toContain("Replacement index");
  } finally {
    advance.mockRestore();
    repo.cleanup();
  }
});

test("a Git timeout rejects prompt compilation instead of returning partial memory", async () => {
  const repo = createTempGitRepo();
  const timedOut = Object.assign(new Error("Git timed out"), {
    code: "ETIMEDOUT",
  });
  const run = processRunner.execBounded;
  const git = spyOn(processRunner, "execBounded").mockImplementation(
    (command, args, options) =>
      options.cwd === repo.dir && args.includes("show")
        ? Promise.reject(timedOut)
        : run(command, args, options),
  );
  try {
    await writeFile(join(repo.dir, "MEMORY.md"), "# Index\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "index");
    await expect(
      compileLocalSystemPrompt({
        memoryDir: repo.dir,
        conversationId: "conversation",
        agent: {
          id: "agent",
          name: "test",
          system: "{CORE_MEMORY}",
          tags: [],
          model: "",
          model_settings: {},
        },
      }),
    ).rejects.toBe(timedOut);
  } finally {
    git.mockRestore();
    repo.cleanup();
  }
});
