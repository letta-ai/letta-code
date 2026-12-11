import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";
import {
  MEMORY_CONSTRAINTS_CONFIG_PATH,
  MEMORY_CONSTRAINTS_UPDATE_ENV,
  MEMORY_CONSTRAINTS_VALIDATOR_NAME,
} from "./memory-constraints";
import { commitMemoryWrite, initializeLocalMemoryRepo } from "./memory-git";
import {
  buildPreCommitHookScript,
  installPreCommitHook,
  installSharedMemoryPreCommitHook,
} from "./memory-git-hooks";

let template: string;
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "pc-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: template });
  execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: template });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: template,
  });
});
afterAll(() => removeTestDirWithLockRetry(template));

function initRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  cpSync(template, repo, { recursive: true });
  return repo;
}

function tryCommit(
  repo: string,
  message: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return spawnSync("git", ["commit", "-m", message], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
}

function runPreCommitHook(cwd: string) {
  return spawnSync(
    "git",
    [
      "-c",
      `alias.run-memory-hook=!cd "\${GIT_PREFIX:-.}" && exec "$(git rev-parse --git-path hooks/pre-commit)"`,
      "run-memory-hook",
    ],
    { cwd, encoding: "utf8" },
  );
}

function v2Memory(body: string, name = "Notes"): string {
  return `---\nname: ${name}\ndescription: Test memory\n---\n${body}`;
}

function seedConstraints(repo: string, config: Record<string, unknown>): void {
  writeFileSync(
    join(repo, MEMORY_CONSTRAINTS_CONFIG_PATH),
    `${JSON.stringify({ version: 1, ...config }, null, 2)}\n`,
  );
  execFileSync("git", ["add", MEMORY_CONSTRAINTS_CONFIG_PATH], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "seed constraints"], { cwd: repo });
}

describe("MemFS v2 pre-commit hook", () => {
  let repo = "";

  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  test("validates the staged tree when invoked directly from a subdirectory", async () => {
    repo = initRepo("memfs-v2-subdirectory-");
    await installPreCommitHook(repo, true);
    const reference = join(repo, "reference");
    mkdirSync(reference);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(reference, "MEMORY.md"), "# Reference\n");
    writeFileSync(join(reference, "notes.md"), v2Memory("Reference notes.\n"));
    execFileSync("git", ["add", "."], { cwd: repo });

    expect(runPreCommitHook(reference).status).toBe(0);

    writeFileSync(join(repo, "persona.md"), "Invalid root memory.\n");
    writeFileSync(join(reference, "notes.md"), "Invalid nested memory.\n");
    execFileSync("git", ["add", "persona.md", "reference/notes.md"], {
      cwd: repo,
    });
    const invalid = runPreCommitHook(reference);
    expect(invalid.status).toBe(1);
    const output = invalid.stdout + invalid.stderr;
    expect(output).toContain("persona.md: missing frontmatter");
    expect(output).toContain("reference/notes.md: missing frontmatter");
  });

  test.skipIf(process.platform === "win32")(
    "validates a memory filename with a stage-like prefix",
    async () => {
      repo = initRepo("memfs-v2-stage-prefix-");
      await installPreCommitHook(repo, true);
      const path = "1:notes.md";
      writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
      writeFileSync(join(repo, path), v2Memory("Valid notes.\n"));
      execFileSync("git", ["add", "--", "MEMORY.md", path], { cwd: repo });
      const valid = tryCommit(repo, "commit valid stage-like path");
      expect(valid.status).toBe(0);

      writeFileSync(join(repo, path), "Invalid memory.\n");
      execFileSync("git", ["add", "--", path], { cwd: repo });
      const invalid = tryCommit(repo, "reject invalid stage-like path");
      expect(invalid.status).toBe(1);
      expect(invalid.stdout + invalid.stderr).toContain(
        `${path}: missing frontmatter`,
      );
    },
  );

  test("fails with the path and stage of an unmerged Markdown file", async () => {
    repo = initRepo("memfs-v2-unmerged-");
    await installPreCommitHook(repo, true);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    const path = "notes.md";
    writeFileSync(join(repo, path), v2Memory("Base notes.\n"));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed memory"], { cwd: repo });
    execFileSync("git", ["switch", "-qc", "other"], { cwd: repo });
    writeFileSync(join(repo, path), v2Memory("Other notes.\n"));
    execFileSync("git", ["commit", "-qam", "edit other notes"], { cwd: repo });
    execFileSync("git", ["switch", "-q", "main"], { cwd: repo });
    writeFileSync(join(repo, path), v2Memory("Main notes.\n"));
    execFileSync("git", ["commit", "-qam", "edit main notes"], { cwd: repo });
    const merge = spawnSync("git", ["merge", "--no-edit", "other"], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(merge.status).toBe(1);
    expect(merge.stdout).toContain(`Merge conflict in ${path}`);

    const result = runPreCommitHook(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Memory validation could not read Git contents. No files were committed.",
    );
    expect(result.stderr).toContain(`${path}: unmerged index entry (stage 1)`);
  });

  test("commits a staged Markdown deletion", async () => {
    repo = initRepo("memfs-v2-deletion-");
    await installPreCommitHook(repo, true);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "notes.md"), v2Memory("Unused notes.\n"));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed memory"], { cwd: repo });
    execFileSync("git", ["rm", "--", "notes.md"], { cwd: repo });

    expect(tryCommit(repo, "delete unused notes").status).toBe(0);
    expect(
      execFileSync("git", ["ls-tree", "HEAD", "--", "notes.md"], {
        cwd: repo,
        encoding: "utf8",
      }),
    ).toBe("");
  });

  test.each(["skills/my skill.md", "skills/café.md"])(
    "rejects flat skill path %s intact in v2 mode",
    async (path) => {
      repo = initRepo("memfs-v2-skill-path-");
      await installPreCommitHook(repo, true);
      writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
      mkdirSync(join(repo, "skills"));
      writeFileSync(join(repo, path), "# Skill\n");
      execFileSync("git", ["add", "MEMORY.md", path], { cwd: repo });

      const result = tryCommit(repo, "reject flat skill");
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        `${path}: invalid skill path`,
      );
    },
  );

  test.each(["modify", "delete", "rename", "mode", "create"])(
    "protects config-selected files against %s, including non-Markdown",
    async (operation) => {
      repo = initRepo("memfs-readonly-");
      seedConstraints(repo, { readOnlyFiles: ["locked.*"] });
      writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
      writeFileSync(join(repo, "locked.txt"), "accepted\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-qm", "seed memory"], { cwd: repo });
      await installPreCommitHook(repo, true);
      if (operation === "modify")
        writeFileSync(join(repo, "locked.txt"), "changed\n");
      if (operation === "delete")
        execFileSync("git", ["rm", "locked.txt"], { cwd: repo });
      if (operation === "rename")
        execFileSync("git", ["mv", "locked.txt", "other.txt"], { cwd: repo });
      if (operation === "mode")
        execFileSync("git", ["update-index", "--chmod=+x", "locked.txt"], {
          cwd: repo,
        });
      if (operation === "create")
        writeFileSync(join(repo, "locked.new"), "new\n");
      if (operation !== "mode")
        execFileSync("git", ["add", "-A"], { cwd: repo });
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      });
      const result = tryCommit(repo, "reject protected change");
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("read-only");
      expect(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repo,
          encoding: "utf8",
        }),
      ).toBe(head);
    },
  );

  test("requires indexes for Markdown directories while ignoring skills", async () => {
    repo = initRepo("memfs-v2-hook-");
    await installPreCommitHook(repo, true);

    mkdirSync(join(repo, "silent"));
    mkdirSync(join(repo, "skills", "demo"), { recursive: true });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, "persona.md"),
      '---\nname: "Persona"\ndescription: "Identity"\n---\nPersistent.\n',
    );
    writeFileSync(join(repo, "silent", "notes.md"), "Not projected.\n");
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "Skill format.\n");
    execFileSync(
      "git",
      ["add", "MEMORY.md", "persona.md", "silent", "skills"],
      {
        cwd: repo,
      },
    );
    const missingIndex = tryCommit(repo, "reject unindexed memory");
    expect(missingIndex.status).not.toBe(0);
    expect(missingIndex.stdout + missingIndex.stderr).toContain(
      "silent/notes.md: missing required index silent/MEMORY.md",
    );

    writeFileSync(
      join(repo, "silent", "MEMORY.md"),
      "# Silent is now memory\n",
    );
    execFileSync("git", ["add", "silent/MEMORY.md"], { cwd: repo });
    const activatedDirectory = spawnSync(
      "git",
      ["commit", "-m", "activate silent directory"],
      { cwd: repo, encoding: "utf8" },
    );
    expect(activatedDirectory.status).not.toBe(0);
    expect(activatedDirectory.stdout + activatedDirectory.stderr).toContain(
      "silent/notes.md: missing frontmatter",
    );

    writeFileSync(join(repo, "silent", "notes.md"), v2Memory("Indexed.\n"));
    execFileSync("git", ["add", "silent/notes.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed valid v2 memory"], {
      cwd: repo,
    });
    writeFileSync(
      join(repo, "persona.md"),
      '---\nname: "Persona"\ndescription: "Identity"\nextra: "no"\n---\nPersistent.\n',
    );
    execFileSync("git", ["add", "persona.md"], { cwd: repo });
    const extraKey = spawnSync("git", ["commit", "-m", "invalid frontmatter"], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(extraKey.status).not.toBe(0);
    expect(extraKey.stdout + extraKey.stderr).toContain(
      "unknown frontmatter key 'extra' (allowed: name description)",
    );
  });

  test("limits the combined root memory while excluding deferred child files", async () => {
    repo = initRepo("memfs-v2-core-limit-");
    seedConstraints(repo, {
      maxDepth: 2,
      maxFileCharacters: 1_000,
      maxCoreMemoryCharacters: 220,
    });
    await installPreCommitHook(repo, true);

    mkdirSync(join(repo, "reference"));
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "reference", "MEMORY.md"), "# Reference\n");
    writeFileSync(
      join(repo, "reference", "large.md"),
      v2Memory("d".repeat(700)),
    );
    writeFileSync(join(repo, "persona.md"), v2Memory("p".repeat(70)));
    writeFileSync(join(repo, "soul.md"), v2Memory("s".repeat(70)));
    execFileSync("git", ["add", "."], { cwd: repo });

    const result = tryCommit(repo, "reject oversized core memory");
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain(
      "characters exceeds 220 from maxCoreMemoryCharacters",
    );
    expect(output).not.toContain("reference/large.md: core memory");
  });

  test("applies the default file limit unless the first glob override matches", async () => {
    repo = initRepo("memfs-v2-constraints-");
    seedConstraints(repo, {
      maxFileCharacters: 80,
      fileCharacterLimits: [
        { pattern: "reference/**/*.md", maxCharacters: 220 },
        { pattern: "reference/private/**", maxCharacters: 60 },
      ],
    });
    await installPreCommitHook(repo, true);

    mkdirSync(join(repo, "reference", "private"), { recursive: true });
    mkdirSync(join(repo, "skills", "demo"), { recursive: true });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "reference", "MEMORY.md"), "# Reference\n");
    writeFileSync(
      join(repo, "reference", "private", "MEMORY.md"),
      "# Private\n",
    );
    writeFileSync(
      join(repo, "reference", "private", "notes.md"),
      v2Memory("r".repeat(100)),
    );
    writeFileSync(join(repo, "persona.md"), v2Memory("p".repeat(100)));
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "s".repeat(500));
    execFileSync("git", ["add", "."], { cwd: repo });

    const result = tryCommit(repo, "check file limits");
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain("persona.md:");
    expect(output).toContain("exceeds 80 from maxFileCharacters");
    expect(output).not.toContain("reference/private/notes.md:");
    expect(output).not.toContain("skills/demo/SKILL.md:");
  });

  test("enforces directory depth on the projected staged tree", async () => {
    repo = initRepo("memfs-v2-depth-");
    seedConstraints(repo, { maxDepth: 1 });
    await installPreCommitHook(repo, true);

    mkdirSync(join(repo, "reference", "deep"), { recursive: true });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "reference", "MEMORY.md"), "# Reference\n");
    writeFileSync(join(repo, "reference", "deep", "MEMORY.md"), "# Deep\n");
    writeFileSync(
      join(repo, "reference", "deep", "notes.md"),
      v2Memory("Nested.\n"),
    );
    execFileSync("git", ["add", "."], { cwd: repo });

    const result = tryCommit(repo, "check depth");
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain(
      "reference/deep/MEMORY.md: depth 2 exceeds maxDepth 1",
    );
    expect(output).toContain(
      "reference/deep/notes.md: depth 2 exceeds maxDepth 1",
    );
  });

  test("counts characters in the staged snapshot instead of bytes or working content", async () => {
    repo = initRepo("memfs-v2-staged-size-");
    const content = v2Memory("🧠");
    seedConstraints(repo, {
      maxFileCharacters: Array.from(content).length,
    });
    await installPreCommitHook(repo, true);

    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "persona.md"), content);
    execFileSync("git", ["add", "MEMORY.md", "persona.md"], { cwd: repo });
    writeFileSync(join(repo, "persona.md"), `${content}unstaged`);

    expect(tryCommit(repo, "use staged size").status).toBe(0);
  });

  test("keeps v2 constraints active when the root marker is staged for deletion", async () => {
    repo = initRepo("memfs-v2-delete-marker-");
    seedConstraints(repo, { maxFileCharacters: 80 });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "persona.md"), v2Memory("Short.\n"));
    execFileSync("git", ["add", "MEMORY.md", "persona.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed v2 memory"], { cwd: repo });
    await installPreCommitHook(repo, true);

    execFileSync("git", ["rm", "MEMORY.md"], { cwd: repo });
    writeFileSync(join(repo, "persona.md"), v2Memory("p".repeat(100)));
    execFileSync("git", ["add", "persona.md"], { cwd: repo });

    const result = tryCommit(repo, "delete marker and grow memory");
    expect(result.status).not.toBe(0);
    const output = result.stdout + result.stderr;
    expect(output).toContain(
      "MEMORY.md: root memory index is required for MemFS v2",
    );
    expect(output).toContain(
      "persona.md: 145 characters exceeds 80 from maxFileCharacters",
    );
  });

  test("rejects symlinked memory Markdown instead of counting its target path", async () => {
    repo = initRepo("memfs-v2-symlink-");
    seedConstraints(repo, { maxFileCharacters: 80 });
    await installPreCommitHook(repo, true);

    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      encoding: "utf8",
      input: "huge.txt",
    }).trim();
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `120000,${blob},MEMORY.md`],
      { cwd: repo },
    );

    const result = tryCommit(repo, "add symlinked index");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "MEMORY.md: memory Markdown must be a regular file",
    );
  });

  test("blocks only size problems in files the commit changes", async () => {
    repo = initRepo("memfs-v2-changed-size-");
    seedConstraints(repo, { maxFileCharacters: 80 });
    mkdirSync(join(repo, "skills", "demo"), { recursive: true });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "a.md"), v2Memory("Short.\n", "A"));
    writeFileSync(join(repo, "b.md"), v2Memory("Short.\n", "B"));
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "Skill.\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed memory"], { cwd: repo });
    writeFileSync(join(repo, "b.md"), v2Memory("b".repeat(100), "B"));
    execFileSync("git", ["add", "b.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "grow b without hook"], {
      cwd: repo,
    });
    await installPreCommitHook(repo, true);

    for (const path of ["a.md", "skills/demo/SKILL.md"]) {
      writeFileSync(join(repo, path), v2Memory(`Edited ${path}.\n`, "A"));
      execFileSync("git", ["add", path], { cwd: repo });
      const unrelated = tryCommit(repo, `edit ${path}`);
      const output = unrelated.stdout + unrelated.stderr;
      expect(unrelated.status).toBe(0);
      expect(output).toContain(
        "Memory validation warnings (existing problems this commit does not change):",
      );
      expect(output).toContain(
        "b.md: 141 characters exceeds 80 from maxFileCharacters",
      );
    }

    writeFileSync(join(repo, "b.md"), v2Memory("b".repeat(120), "B"));
    execFileSync("git", ["add", "b.md"], { cwd: repo });
    const grown = tryCommit(repo, "grow b again");
    const output = grown.stdout + grown.stderr;
    expect(grown.status).not.toBe(0);
    expect(output).toContain("Memory validation blocked this commit.");
    expect(output).toContain(
      "These problems are in files this commit adds, changes or removes.",
    );
    expect(output).toContain(
      "b.md: 161 characters exceeds 80 from maxFileCharacters",
    );
  });

  test("blocks a commit that grows an unrelated file past the limit", async () => {
    repo = initRepo("memfs-v2-new-overflow-");
    seedConstraints(repo, { maxFileCharacters: 80 });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "a.md"), v2Memory("Short.\n", "A"));
    writeFileSync(join(repo, "b.md"), v2Memory("Short.\n", "B"));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed memory"], { cwd: repo });
    await installPreCommitHook(repo, true);

    writeFileSync(join(repo, "a.md"), v2Memory("Edited.\n", "A"));
    writeFileSync(join(repo, "b.md"), v2Memory("b".repeat(100), "B"));
    execFileSync("git", ["add", "a.md", "b.md"], { cwd: repo });
    const result = tryCommit(repo, "edit a and overflow b");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "b.md: 141 characters exceeds 80 from maxFileCharacters",
    );
  });

  test("streams staged files larger than the default child-process buffer", async () => {
    repo = initRepo("memfs-v2-large-file-");
    seedConstraints(repo, {
      maxFileCharacters: 2_000_000,
      maxCoreMemoryCharacters: 2_000_000,
    });
    await installPreCommitHook(repo, true);

    writeFileSync(join(repo, "MEMORY.md"), "m".repeat(1_100_000));
    execFileSync("git", ["add", "MEMORY.md"], { cwd: repo });
    expect(tryCommit(repo, "allow configured large file").status).toBe(0);
  });

  test("rejects globstars that are not complete path segments", async () => {
    repo = initRepo("memfs-v2-invalid-glob-");
    seedConstraints(repo, {
      fileCharacterLimits: [{ pattern: "reference/**.md", maxCharacters: 100 }],
    });
    await installPreCommitHook(repo, true);

    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    execFileSync("git", ["add", "MEMORY.md"], { cwd: repo });
    const result = tryCommit(repo, "reject ambiguous globstar");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "'**' must be a complete path segment",
    );
  });

  test("rejects unsupported config versions", async () => {
    repo = initRepo("memfs-v2-config-version-");
    seedConstraints(repo, { version: 2, maxDepth: 1 });
    await installPreCommitHook(repo, true);

    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    execFileSync("git", ["add", "MEMORY.md"], { cwd: repo });
    const result = tryCommit(repo, "reject unsupported config");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      ".memfs.config.json: version must be 1",
    );
  });

  test("protects and validates the tracked constraint config", async () => {
    repo = initRepo("memfs-v2-protected-constraints-");
    seedConstraints(repo, { maxDepth: 2 });
    await installPreCommitHook(repo, true);

    expect(
      existsSync(
        join(repo, ".git", "hooks", MEMORY_CONSTRAINTS_VALIDATOR_NAME),
      ),
    ).toBe(true);
    writeFileSync(
      join(repo, MEMORY_CONSTRAINTS_CONFIG_PATH),
      '{"maxDepth":"deep"}\n',
    );
    execFileSync("git", ["add", MEMORY_CONSTRAINTS_CONFIG_PATH], { cwd: repo });

    const protectedResult = tryCommit(repo, "change constraints");
    expect(protectedResult.status).not.toBe(0);
    expect(protectedResult.stdout + protectedResult.stderr).toContain(
      "requires human approval to change",
    );

    const invalidResult = tryCommit(repo, "approve invalid constraints", {
      ...process.env,
      [MEMORY_CONSTRAINTS_UPDATE_ENV]: "1",
    });
    expect(invalidResult.status).not.toBe(0);
    expect(invalidResult.stdout + invalidResult.stderr).toContain(
      "maxDepth must be a non-negative integer",
    );

    writeFileSync(
      join(repo, MEMORY_CONSTRAINTS_CONFIG_PATH),
      '{"version":1,"maxDepth":3}\n',
    );
    execFileSync("git", ["add", MEMORY_CONSTRAINTS_CONFIG_PATH], { cwd: repo });
    expect(
      tryCommit(repo, "approve valid constraints", {
        ...process.env,
        [MEMORY_CONSTRAINTS_UPDATE_ENV]: "1",
      }).status,
    ).toBe(0);

    execFileSync("git", ["rm", MEMORY_CONSTRAINTS_CONFIG_PATH], { cwd: repo });
    const deleteResult = tryCommit(repo, "delete constraints");
    expect(deleteResult.status).not.toBe(0);
    expect(deleteResult.stdout + deleteResult.stderr).toContain(
      "requires human approval to change",
    );
  });
});

describe("local memory commit hook policy", () => {
  let repo = "";
  const author = {
    agentId: "agent-local-hook-policy",
    authorName: "Local Hook Test",
    authorEmail: "local-hook-test@letta.com",
  };

  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  test("keeps root-marker validation after a local memory write", async () => {
    repo = mkdtempSync(join(tmpdir(), "local-root-hook-policy-"));
    await initializeLocalMemoryRepo({
      memoryDir: repo,
      agentId: author.agentId,
      authorName: author.authorName,
      files: [
        { relativePath: "MEMORY.md", content: "# Memory\n" },
        {
          relativePath: "persona.md",
          content: v2Memory("Initial.\n", "Persona"),
        },
      ],
    });

    writeFileSync(join(repo, "persona.md"), v2Memory("Updated.\n", "Persona"));
    const committed = await commitMemoryWrite({
      memoryDir: repo,
      pathspecs: ["persona.md"],
      reason: "test: update root memory",
      author,
      syncMode: "local",
    });

    expect(committed.committed).toBe(true);
    expect(
      readFileSync(join(repo, ".git", "letta-memory-layout-policy"), "utf8"),
    ).toBe("root-marker\n");

    writeFileSync(join(repo, "notes.md"), "Missing frontmatter.\n");
    await expect(
      commitMemoryWrite({
        memoryDir: repo,
        pathspecs: ["notes.md"],
        reason: "test: reject invalid root memory",
        author,
        syncMode: "local",
      }),
    ).rejects.toThrow("Memory validation failed");

    rmSync(join(repo, "MEMORY.md"));
    await expect(
      commitMemoryWrite({
        memoryDir: repo,
        pathspecs: ["MEMORY.md"],
        reason: "test: reject root marker deletion",
        author,
        syncMode: "local",
      }),
    ).rejects.toThrow("root memory index is required for MemFS v2");
    expect(
      readFileSync(join(repo, ".git", "letta-memory-layout-policy"), "utf8"),
    ).toBe("root-marker\n");
  });
});

describe("shared-memory pre-commit hook", () => {
  let repo = "";

  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  test("rejects an unrelated commit when tracked memory is already invalid", async () => {
    repo = initRepo("shared-memory-existing-invalid-");
    writeFileSync(join(repo, "invalid.md"), "missing frontmatter\n");
    execFileSync("git", ["add", "invalid.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed invalid memory"], {
      cwd: repo,
    });
    await installSharedMemoryPreCommitHook(repo);

    writeFileSync(join(repo, "unrelated.txt"), "not memory\n");
    execFileSync("git", ["add", "unrelated.txt"], { cwd: repo });
    const result = tryCommit(repo, "reject existing invalid memory");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "invalid.md: missing frontmatter",
    );
  });

  test("validates a large tracked tree without passing every path to the runtime", async () => {
    repo = initRepo("shared-memory-many-paths-");
    for (let index = 0; index < 240; index += 1) {
      writeFileSync(
        join(
          repo,
          `notes-${String(index).padStart(4, "0")}-${"x".repeat(145)}.md`,
        ),
        v2Memory("valid\n"),
      );
    }
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed many memory files"], {
      cwd: repo,
    });
    await installSharedMemoryPreCommitHook(repo);

    const shim = join(repo, "git-bash-runtime");
    writeFileSync(
      shim,
      `#!/bin/sh
length=0
for arg do length=$((length + \${#arg} + 1)); done
if [ "$length" -gt 32767 ]; then
  echo "simulated Windows command line limit" >&2
  exit 90
fi
exec node "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      buildPreCommitHookScript({ execPath: shim, electron: false }),
      { mode: 0o755 },
    );

    writeFileSync(join(repo, "unrelated.txt"), "not memory\n");
    execFileSync("git", ["add", "unrelated.txt"], { cwd: repo });
    const valid = tryCommit(repo, "commit despite many memory paths");
    expect(valid.stdout + valid.stderr).not.toContain(
      "simulated Windows command line limit",
    );
    expect(valid.status).toBe(0);

    const firstMemoryPath = `notes-0000-${"x".repeat(145)}.md`;
    writeFileSync(join(repo, firstMemoryPath), "invalid\n");
    execFileSync("git", ["add", firstMemoryPath], { cwd: repo });
    const invalid = tryCommit(repo, "reject bad memory in large tree");
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout + invalid.stderr).toContain("missing frontmatter");
  }, 30_000);
});
