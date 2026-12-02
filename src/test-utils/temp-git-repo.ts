import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempGitRepo {
  dir: string;
  git: (...args: string[]) => string;
  cleanup: () => void;
}

export function runTestGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    },
  }).trim();
}

export function initGitRepo(dir: string): TempGitRepo {
  const git = (...args: string[]): string => runTestGit(dir, args);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Letta Test");
  git("config", "user.email", "test@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.eol", "lf");
  return {
    dir,
    git,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function createTempGitRepo(prefix = "letta-test-repo-"): TempGitRepo {
  return initGitRepo(mkdtempSync(join(tmpdir(), prefix)));
}
