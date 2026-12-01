import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedCliTestEnv } from "@/test-utils/test-process-env";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_ID = "agent-headless-memory-sync-test";

const FIXTURE = `
import { writeFileSync } from "node:fs";
import { __testSetBackend } from "./src/backend";
import { __testOverrideGetClient } from "./src/backend/api/client";
import { setConfiguredBackendMode } from "./src/backend/backend-mode";
import { FakeHeadlessBackend } from "./src/backend/dev/fake-headless-backend";
import { createAssistantMessageStream } from "./src/backend/dev/headless-turn-executor";
import { parseCliArgs } from "./src/cli/args";
import { handleHeadlessCommand } from "./src/headless";
import { settingsManager } from "./src/settings-manager";
import { backgroundTasks } from "./src/tools/impl/process_manager";

await settingsManager.reset();
await settingsManager.initialize();
const agentId = process.env.TEST_AGENT_ID;
const mode = process.env.TEST_MODE;
const markerPath = process.env.TEST_MARKER_PATH;
settingsManager.setMemfsEnabled(agentId, true);
__testOverrideGetClient(async () => ({
  apiKey: "test-token",
  agents: {
    retrieve: async () => ({ id: agentId, tags: ["git-memory-enabled"] }),
    update: async () => ({ id: agentId, tags: ["git-memory-enabled"] }),
    recompile: async () => "",
  },
}));
globalThis.fetch = async (input) => {
  if (String(input).endsWith("/repositories")) {
    return Response.json({ repositories: [] });
  }
  throw new Error("Unexpected fetch: " + String(input));
};

const backend = new FakeHeadlessBackend(agentId, {
  async execute() {
    return createAssistantMessageStream();
  },
});
Object.assign(backend.capabilities, {
  remoteMemfs: true,
  localMemfs: false,
  promptRecompile: false,
});
setConfiguredBackendMode("api");
__testSetBackend(backend);

const controller = new AbortController();
const state = { memoryTaskFinished: false, memoryTaskAborted: false };
controller.signal.addEventListener("abort", () => {
  state.memoryTaskAborted = true;
  writeFileSync(markerPath, JSON.stringify(state));
});
const completion =
  mode === "one-shot"
    ? new Promise((resolve) => {
        setTimeout(() => {
          state.memoryTaskFinished = true;
          writeFileSync(markerPath, JSON.stringify(state));
          resolve();
        }, 250);
      })
    : new Promise(() => {});

backgroundTasks.set("memory-sync-test-task", {
  description: "Background memory repair",
  subagentType: "memory",
  subagentId: "memory-sync-test-task",
  status: "running",
  outputFile: "",
  startTime: new Date(),
  runtimeScope: { agentId, conversationId: "default" },
  abortController: controller,
  completion,
});
writeFileSync(markerPath, JSON.stringify(state));

const argv =
  mode === "one-shot"
    ? [
        "bun",
        "letta",
        "--agent",
        agentId,
        "--conversation",
        "default",
        "-p",
        "Say hello",
        "--output-format",
        "text",
        "--memfs-startup",
        "skip",
        "--no-mods",
      ]
    : [
        "bun",
        "letta",
        "--agent",
        agentId,
        "--conversation",
        "default",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--memfs-startup",
        "skip",
        "--no-mods",
      ];

await handleHeadlessCommand(parseCliArgs(argv, true), undefined, undefined, undefined, false);
`;

const BIDI_FAILURE_FIXTURE = `
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { __testSetBackend } from "./src/backend";
import { __testOverrideGetClient } from "./src/backend/api/client";
import { setConfiguredBackendMode } from "./src/backend/backend-mode";
import { FakeHeadlessBackend } from "./src/backend/dev/fake-headless-backend";
import { createAssistantMessageStream } from "./src/backend/dev/headless-turn-executor";
import { parseCliArgs } from "./src/cli/args";
import { handleHeadlessCommand } from "./src/headless";
import { settingsManager } from "./src/settings-manager";

await settingsManager.reset();
await settingsManager.initialize();
const agentId = process.env.TEST_AGENT_ID;
const memoryDir = process.env.TEST_MEMORY_DIR;
const remoteDir = process.env.TEST_REMOTE_DIR;
const hookPath = join(remoteDir, "hooks", "pre-receive");
settingsManager.setMemfsEnabled(agentId, true);
__testOverrideGetClient(async () => ({
  apiKey: "test-token",
  agents: {
    retrieve: async () => ({ id: agentId, tags: ["git-memory-enabled"] }),
    update: async () => ({ id: agentId, tags: ["git-memory-enabled"] }),
    recompile: async () => "",
  },
}));
globalThis.fetch = async (input) => {
  if (String(input).endsWith("/repositories")) {
    return Response.json({ repositories: [] });
  }
  throw new Error("Unexpected fetch: " + String(input));
};

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Memory Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Memory Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
};

const writeRejectHook = (token) => {
  writeFileSync(
    hookPath,
    "#!/bin/sh\\necho \\"" + token + "\\" >&2\\nexit 1\\n",
    "utf8",
  );
  chmodSync(hookPath, 0o755);
};

const commitMemoryFile = (name, content) => {
  writeFileSync(join(memoryDir, name), content, "utf8");
  execFileSync("git", ["-c", "commit.gpgsign=false", "add", name], { cwd: memoryDir, env: gitEnv });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "update " + name], { cwd: memoryDir, env: gitEnv });
};

let turns = 0;
const backend = new FakeHeadlessBackend(agentId, {
  async execute() {
    turns += 1;
    if (turns === 1) {
      writeRejectHook("hook-reject-turn-1");
    } else if (turns === 2) {
      writeRejectHook("hook-reject-turn-2");
    } else if (turns === 3) {
      rmSync(hookPath, { force: true });
    } else if (turns === 4) {
      commitMemoryFile("turn-4.md", "pending turn 4\\n");
      writeRejectHook("hook-reject-turn-4");
    }
    return createAssistantMessageStream();
  },
});
Object.assign(backend.capabilities, {
  remoteMemfs: true,
  localMemfs: false,
  promptRecompile: false,
});
setConfiguredBackendMode("api");
__testSetBackend(backend);

const argv = [
  "bun",
  "letta",
  "--agent",
  agentId,
  "--conversation",
  "default",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--memfs-startup",
  "skip",
  "--no-mods",
];

await handleHeadlessCommand(parseCliArgs(argv, true), undefined, undefined, undefined, false);
`;

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Memory Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
    },
  ).trim();
}

function setupMemoryRepo(home: string, agentId: string) {
  const remote = join(home, "remote.git");
  const memoryDir = join(home, ".letta", "agents", agentId, "memory");
  mkdirSync(memoryDir, { recursive: true });
  git(home, ["init", "--bare", remote]);
  git(memoryDir, ["init", "-b", "main"]);
  writeFileSync(join(memoryDir, "note.md"), "base\n", "utf8");
  git(memoryDir, ["add", "note.md"]);
  git(memoryDir, ["commit", "-m", "initial"]);
  git(memoryDir, ["remote", "add", "origin", remote]);
  git(memoryDir, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  writeFileSync(join(memoryDir, "pending.md"), "pending commit\n", "utf8");
  git(memoryDir, ["add", "pending.md"]);
  git(memoryDir, ["commit", "-m", "pending memory commit"]);
  return { remote, memoryDir };
}

describe("headless memory sync waiting and exit behavior", () => {
  test("one-shot headless waits for sync and running repairs and prints plain-text stderr on failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-headless-oneshot-sync-"));
    try {
      const { remote } = setupMemoryRepo(home, AGENT_ID);
      const countFile = join(remote, "pre-receive-count");
      const hookPath = join(remote, "hooks", "pre-receive");
      writeFileSync(
        hookPath,
        `#!/bin/sh\necho x >> "${countFile.replace(/\\/g, "/")}"\necho "rejected by remote" >&2\nexit 1\n`,
        "utf8",
      );
      chmodSync(hookPath, 0o755);

      const markerPath = join(home, "task-state.json");
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          FIXTURE,
        ],
        {
          cwd: REPO_ROOT,
          env: createIsolatedCliTestEnv({
            HOME: home,
            LETTA_CONFIG_DIR: join(home, ".letta"),
            USER_CWD: home,
            LETTA_API_KEY: "test-token",
            LETTA_SKIP_KEYCHAIN_CHECK: "1",
            LETTA_DISABLE_MODS: "1",
            TEST_AGENT_ID: AGENT_ID,
            TEST_MODE: "one-shot",
            TEST_MARKER_PATH: markerPath,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });

      expect(exitCode).toBe(0);
      expect(stderr).toContain("push_failed");
      expect(stderr).not.toContain("<system-reminder>");
      expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(
        1,
      );
      const marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
        memoryTaskFinished: boolean;
        memoryTaskAborted: boolean;
      };
      expect(marker.memoryTaskFinished).toBe(true);
      expect(marker.memoryTaskAborted).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("bidirectional headless caps hanging sync at 8 seconds and exits without cancelling running repairs", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-headless-bidi-sync-"));
    let pushRequests = 0;
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((req, _res) => {
      if (req.url?.includes("git-receive-pack")) pushRequests += 1;
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolveListen);
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const { memoryDir } = setupMemoryRepo(home, AGENT_ID);
      git(memoryDir, [
        "remote",
        "set-url",
        "origin",
        `http://127.0.0.1:${address.port}/repo.git`,
      ]);

      const markerPath = join(home, "task-state.json");
      const startedAt = Date.now();
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          FIXTURE,
        ],
        {
          cwd: REPO_ROOT,
          env: createIsolatedCliTestEnv({
            HOME: home,
            LETTA_CONFIG_DIR: join(home, ".letta"),
            USER_CWD: home,
            LETTA_API_KEY: "test-token",
            LETTA_SKIP_KEYCHAIN_CHECK: "1",
            LETTA_DISABLE_MODS: "1",
            TEST_AGENT_ID: AGENT_ID,
            TEST_MODE: "bidirectional",
            TEST_MARKER_PATH: markerPath,
          }),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      let sentFirst = false;
      let results = 0;
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        buffer += chunk;
        while (buffer.includes("\n")) {
          const idx = buffer.indexOf("\n");
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          try {
            const event = JSON.parse(line) as {
              type?: string;
              subtype?: string;
            };
            if (
              !sentFirst &&
              event.type === "system" &&
              event.subtype === "init"
            ) {
              sentFirst = true;
              child.stdin.write(
                `${JSON.stringify({ type: "user", message: { role: "user", content: "Turn 1" } })}\n`,
              );
            } else if (event.type === "result") {
              results += 1;
              if (results === 1) {
                child.stdin.write(
                  `${JSON.stringify({ type: "user", message: { role: "user", content: "Turn 2" } })}\n`,
                );
              } else if (results === 2) {
                child.stdin.end();
              }
            }
          } catch {}
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });
      const elapsedMs = Date.now() - startedAt;

      expect(exitCode, stdout + stderr).toBe(0);
      expect(results).toBe(2);
      expect(pushRequests).toBeGreaterThanOrEqual(1);
      expect(elapsedMs).toBeGreaterThanOrEqual(7_000);
      expect(elapsedMs).toBeLessThan(25_000);
      expect(stderr).not.toContain("push_failed");
      const marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
        memoryTaskFinished: boolean;
        memoryTaskAborted: boolean;
      };
      expect(marker.memoryTaskAborted).toBe(false);
      expect(marker.memoryTaskFinished).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("bidirectional headless writes deduplicated push_failed warnings to stderr without polluting stdout and clears after recovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-headless-bidi-warn-"));
    try {
      const { remote, memoryDir } = setupMemoryRepo(home, AGENT_ID);
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          BIDI_FAILURE_FIXTURE,
        ],
        {
          cwd: REPO_ROOT,
          env: createIsolatedCliTestEnv({
            HOME: home,
            LETTA_CONFIG_DIR: join(home, ".letta"),
            USER_CWD: home,
            LETTA_API_KEY: "test-token",
            LETTA_SKIP_KEYCHAIN_CHECK: "1",
            LETTA_DISABLE_MODS: "1",
            TEST_AGENT_ID: AGENT_ID,
            TEST_MEMORY_DIR: memoryDir,
            TEST_REMOTE_DIR: remote,
          }),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      let sentFirst = false;
      let results = 0;
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        buffer += chunk;
        while (buffer.includes("\n")) {
          const idx = buffer.indexOf("\n");
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          try {
            const event = JSON.parse(line) as {
              type?: string;
              subtype?: string;
            };
            if (
              !sentFirst &&
              event.type === "system" &&
              event.subtype === "init"
            ) {
              sentFirst = true;
              child.stdin.write(
                `${JSON.stringify({ type: "user", message: { role: "user", content: "Turn 1" } })}\n`,
              );
            } else if (event.type === "result") {
              results += 1;
              if (results < 4) {
                child.stdin.write(
                  `${JSON.stringify({ type: "user", message: { role: "user", content: `Turn ${results + 1}` } })}\n`,
                );
              } else {
                child.stdin.end();
              }
            }
          } catch {}
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });

      expect(exitCode, stdout + stderr).toBe(0);
      expect(results).toBe(4);
      const stdoutLines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      expect(stdoutLines.length).toBeGreaterThan(0);
      for (const line of stdoutLines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      expect(stderr).toContain("push_failed");
      expect(stderr).toContain("hook-reject-turn-1");
      expect(stderr).not.toContain("hook-reject-turn-2");
      expect(stderr).toContain("hook-reject-turn-4");
      expect(stderr).not.toContain("<system-reminder>");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("one-shot headless preserves plain-text stderr warning when sync is blocked", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-headless-oneshot-blocked-"));
    try {
      const remote = join(home, "remote.git");
      const other = join(home, "other");
      const memoryDir = join(home, ".letta", "agents", AGENT_ID, "memory");
      mkdirSync(memoryDir, { recursive: true });
      git(home, ["init", "--bare", remote]);
      git(memoryDir, ["init", "-b", "main"]);
      writeFileSync(join(memoryDir, "note.md"), "base\n", "utf8");
      git(memoryDir, ["add", "note.md"]);
      git(memoryDir, ["commit", "-m", "initial"]);
      git(memoryDir, ["remote", "add", "origin", remote]);
      git(memoryDir, ["push", "-u", "origin", "main"]);
      git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);

      git(home, ["clone", remote, other]);
      writeFileSync(join(other, "note.md"), "remote edit\n", "utf8");
      git(other, ["add", "note.md"]);
      git(other, ["commit", "-m", "remote update"]);
      git(other, ["push", "origin", "main"]);

      git(memoryDir, ["fetch", "origin", "main"]);
      writeFileSync(
        join(memoryDir, "note.md"),
        "uncommitted local edit\n",
        "utf8",
      );

      const markerPath = join(home, "task-state.json");
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          FIXTURE,
        ],
        {
          cwd: REPO_ROOT,
          env: createIsolatedCliTestEnv({
            HOME: home,
            LETTA_CONFIG_DIR: join(home, ".letta"),
            USER_CWD: home,
            LETTA_API_KEY: "test-token",
            LETTA_SKIP_KEYCHAIN_CHECK: "1",
            LETTA_DISABLE_MODS: "1",
            TEST_AGENT_ID: AGENT_ID,
            TEST_MODE: "one-shot",
            TEST_MARKER_PATH: markerPath,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });

      expect(exitCode).toBe(0);
      expect(stderr).toContain("blocked");
      expect(stderr).not.toContain("<system-reminder>");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
