import { describe, expect, test } from "bun:test";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  buildPreCommitHookScript,
  installPostCommitHook,
  installPreCommitHook,
} from "./memory-git-hooks";

describe("MemFS hook runtime", () => {
  test("uses the bundled Electron executable in Git Bash on Windows", () => {
    const script = buildPreCommitHookScript({
      execPath: "C:\\Program Files\\Letta's Desktop\\Letta.exe",
      electron: true,
      platform: "win32",
    });

    expect(script).toContain(
      `ELECTRON_RUN_AS_NODE=1 '/c/Program Files/Letta'"'"'s Desktop/Letta.exe' "$@"`,
    );
    expect(script).toContain("run_memory_node -");
    expect(script).toContain('run_memory_node "$(git rev-parse');
  });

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
