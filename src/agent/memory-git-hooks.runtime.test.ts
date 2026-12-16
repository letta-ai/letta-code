import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  buildPreCommitHookScript,
  installHookFile,
  installMemoryGitHooks,
  installPostCommitHook,
  installPreCommitHook,
} from "./memory-git-hooks";

describe("MemFS hook installation", () => {
  const windows = { platform: "win32", delay: async () => {} } as const;
  let repo: string;
  let path: string;

  function fileError(code: string) {
    return Object.assign(new Error(code), { code });
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "memfs-hooks-"));
    path = join(repo, "hook");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("reinstalling unchanged hooks preserves both files", async () => {
    await installMemoryGitHooks(repo);
    const hooks = ["pre-commit", "post-commit"].map((name) =>
      join(repo, ".git", "hooks", name),
    );
    for (const path of hooks) await utimes(path, 1, 1);

    await installMemoryGitHooks(repo);

    for (const path of hooks) expect((await stat(path)).mtimeMs).toBe(1000);
  });

  test.skipIf(process.platform === "win32")(
    "restores a missing executable bit even when content matches",
    async () => {
      const path = join(repo, ".git", "hooks", "post-commit");
      await installPostCommitHook(repo);
      await chmod(path, 0o644);
      await installPostCommitHook(repo);
      expect((await stat(path)).mode & 0o100).toBe(0o100);
    },
  );

  test.skipIf(process.platform === "win32")(
    "replaces a matching owner-executable hook the current user cannot execute",
    async () => {
      writeFileSync(path, "new");
      await chmod(path, 0o744);
      await installHookFile(path, "new", true, {
        async accessFile(_, mode) {
          if (mode === constants.X_OK) throw fileError("EACCES");
        },
      });
      expect((await stat(path)).mode & 0o777).toBe(0o755);
    },
  );

  test("backs off on Windows sharing errors and skips cleanup after rename", async () => {
    const failures = ["EPERM", "EBUSY", "EACCES"];
    const delays: number[] = [];
    await installHookFile(path, "updated", true, {
      platform: "win32",
      async renameFile(from, to) {
        const code = failures.shift();
        if (code) throw fileError(code);
        await rename(from, to);
      },
      async removeFile() {
        throw fileError("EBUSY");
      },
      async delay(ms) {
        delays.push(ms);
      },
    });
    expect(delays).toEqual([10, 20, 40]);
    expect(readFileSync(path, "utf8")).toBe("updated");
  });

  test.each([
    ["linux", "EPERM"],
    ["win32", "EIO"],
  ] as const)(
    "propagates %s rename failure %s immediately",
    async (platform, code) => {
      const failure = fileError(code);
      await expect(
        installHookFile(path, "new", true, {
          platform,
          async renameFile() {
            throw failure;
          },
          async delay() {
            throw new Error("unexpected retry");
          },
        }),
      ).rejects.toBe(failure);
      expect(await readdir(repo)).toEqual([]);
    },
  );

  test("accepts a concurrent Windows install and retries cleanup of the losing file", async () => {
    let attempts = 0;
    let busy = true;
    await installHookFile(path, "new", true, {
      ...windows,
      async renameFile() {
        if (++attempts === 8) writeFileSync(path, "new");
        throw fileError("EACCES");
      },
      async removeFile(temporary, options) {
        if (busy) {
          busy = false;
          throw fileError("EBUSY");
        }
        await rm(temporary, options);
      },
    });
    expect(attempts).toBe(8);
    expect(await readdir(repo)).toEqual(["hook"]);
  });

  test("preserves the rename failure when content differs and cleanup fails", async () => {
    writeFileSync(path, "old");
    const failure = fileError("EPERM");
    await expect(
      installHookFile(path, "new", true, {
        ...windows,
        async renameFile() {
          throw failure;
        },
        async removeFile() {
          throw fileError("EBUSY");
        },
      }),
    ).rejects.toBe(failure);
    expect(readFileSync(path, "utf8")).toBe("old");
  });

  test("cleanup errors cannot undo a successful concurrent install", async () => {
    await installHookFile(path, "new", true, {
      ...windows,
      async renameFile() {
        writeFileSync(path, "new");
        throw fileError("EPERM");
      },
      async removeFile() {
        throw fileError("EBUSY");
      },
    });
    expect(readFileSync(path, "utf8")).toBe("new");
  });
});

describe("MemFS hook runtime", () => {
  test("validates and commits with the installed runtime when node on PATH fails", async () => {
    const repo = mkdtempSync(join(tmpdir(), "memfs-hook-runtime-"));
    const shimDir = join(repo, "fake runtime's directory");
    const runtime = join(shimDir, "Letta Electron");
    const env = {
      ...process.env,
      PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
      GIT_AUTHOR_NAME: "Test Agent",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Agent",
      GIT_COMMITTER_EMAIL: "test@example.com",
      MEMFS_TEST_RUNTIME_MARKER: "runtime-called",
    };

    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      await installPreCommitHook(repo, true);
      mkdirSync(shimDir);
      writeFileSync(
        runtime,
        '#!/bin/sh\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 91\nprintf "called\\n" >> "$MEMFS_TEST_RUNTIME_MARKER"\nexec bun "$@"\n',
        { mode: 0o755 },
      );
      writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
      writeFileSync(join(repo, "persona.md"), "Missing frontmatter\n");
      execFileSync("git", ["add", "MEMORY.md", "persona.md"], { cwd: repo });

      const hookPath = join(repo, ".git", "hooks", "pre-commit");
      if (process.platform !== "win32") {
        writeFileSync(join(shimDir, "node"), "#!/bin/sh\nexit 92\n", {
          mode: 0o755,
        });
        writeFileSync(
          hookPath,
          buildPreCommitHookScript({ execPath: "node", electron: false }),
          { mode: 0o755 },
        );
        const missingNode = spawnSync("git", ["commit", "-m", "old hook"], {
          cwd: repo,
          env,
          encoding: "utf8",
        });
        expect(missingNode.status).not.toBe(0);
        expect(missingNode.stdout + missingNode.stderr).not.toContain(
          "persona.md: missing frontmatter",
        );
      }

      writeFileSync(
        hookPath,
        buildPreCommitHookScript({ execPath: runtime, electron: true }),
        { mode: 0o755 },
      );

      const invalid = spawnSync("git", ["commit", "-m", "invalid"], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
      expect(invalid.status).not.toBe(0);
      expect(invalid.stdout + invalid.stderr).toContain(
        "persona.md: missing frontmatter",
      );
      expect(readFileSync(join(repo, "runtime-called"), "utf8")).toBe(
        "called\n",
      );

      writeFileSync(
        join(repo, "persona.md"),
        "---\nname: Persona\ndescription: Test identity\n---\nValid.\n",
      );
      execFileSync("git", ["add", "persona.md"], { cwd: repo });
      const valid = spawnSync("git", ["commit", "-m", "valid"], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
      expect(valid.status).toBe(0);
      expect(readFileSync(join(repo, "persona.md"), "utf8")).toContain(
        "Valid.",
      );
      expect(
        readFileSync(join(repo, "runtime-called"), "utf8").split("called\n")
          .length,
      ).toBeGreaterThanOrEqual(4);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("post-commit mirror push suppresses interactive credential prompts", async () => {
    const root = mkdtempSync(join(tmpdir(), "memfs-post-commit-hook-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const helperEnvMarker = join(root, "helper-env");
    const askpassMarker = join(root, "askpass-called");
    const askpassScript =
      process.platform === "win32"
        ? join(root, "fake-askpass.cmd")
        : join(root, "fake-askpass.sh");
    if (process.platform === "win32") {
      writeFileSync(
        askpassScript,
        `@echo off\r\necho invoked>>"${askpassMarker}"\r\nexit /b 1\r\n`,
        "utf8",
      );
    } else {
      writeFileSync(
        askpassScript,
        `#!/bin/sh\necho "$@" >> '${askpassMarker.replaceAll("'", "'\\''")}'\nexit 1\n`,
        { mode: 0o755 },
      );
    }
    const helperMarkerPosix = helperEnvMarker
      .replaceAll("\\", "/")
      .replaceAll("'", "'\\''");
    const globalConfig = join(root, "global.gitconfig");
    writeFileSync(
      globalConfig,
      [
        "[credential]",
        `\thelper = "!f() { printf '%s|%s|%s|%s\\n' \\"$GIT_TERMINAL_PROMPT\\" \\"$GCM_INTERACTIVE\\" \\"$GIT_ASKPASS\\" \\"$SSH_ASKPASS\\" >> '${helperMarkerPosix}'; }; f"`,
        "[core]",
        `\taskPass = "${askpassScript.replaceAll("\\", "/")}"`,
        "",
      ].join("\n"),
      "utf8",
    );

    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      res.end("Unauthorized");
    });

    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }

      execFileSync("git", ["init", "-q", "-b", "main"], {
        cwd: repo,
        windowsHide: true,
      });
      execFileSync(
        "git",
        [
          "config",
          "--local",
          "letta.memoryRepository.url",
          `http://127.0.0.1:${address.port}/mirror.git`,
        ],
        { cwd: repo, windowsHide: true },
      );
      await installPostCommitHook(repo);
      writeFileSync(join(repo, "note.md"), "hello\n", "utf8");
      execFileSync("git", ["add", "note.md"], { cwd: repo, windowsHide: true });

      const commitResult = await new Promise<{
        status: number;
        stderr: string;
      }>((resolve) => {
        execFile(
          "git",
          ["commit", "-m", "mirror push"],
          {
            cwd: repo,
            encoding: "utf8",
            timeout: 10_000,
            windowsHide: true,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "Test Agent",
              GIT_AUTHOR_EMAIL: "test@example.com",
              GIT_COMMITTER_NAME: "Test Agent",
              GIT_COMMITTER_EMAIL: "test@example.com",
              GIT_CONFIG_GLOBAL: globalConfig,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_TERMINAL_PROMPT: "1",
              GCM_INTERACTIVE: "always",
              GIT_ASKPASS: askpassScript,
              SSH_ASKPASS: askpassScript,
            },
          },
          (error, _stdout, stderr) => {
            resolve({ status: error ? 1 : 0, stderr: stderr ?? "" });
          },
        );
      });
      expect(commitResult.status).toBe(0);

      const logPath = join(repo, ".git", "memory-repository-push.log");
      const deadline = Date.now() + 5_000;
      let logContent = "";
      while (Date.now() < deadline) {
        if (existsSync(logPath)) {
          logContent = readFileSync(logPath, "utf8");
          if (logContent.includes("exit=")) break;
        }
        await Bun.sleep(25);
      }

      expect(logContent).toContain("exit=");
      expect(requests.length).toBeGreaterThanOrEqual(1);
      expect(requests[0]).toContain("/mirror.git/");
      expect(existsSync(askpassMarker)).toBe(false);
      expect(existsSync(helperEnvMarker)).toBe(true);
      expect(readFileSync(helperEnvMarker, "utf8").trim().split("\n")[0]).toBe(
        "0|never||",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
