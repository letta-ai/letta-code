import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareSessionExit } from "@/cli/app/session";
import { removeTestDir } from "@/test-utils/test-fs";
import { createIsolatedCliTestEnv } from "@/test-utils/test-process-env";
import { backgroundTasks } from "@/tools/impl/process_manager";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENT_ID = "agent-tui-memory-sync-test";

const TUI_FIXTURE = `
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { Readable, Writable } from "node:stream";
import { render } from "ink";
import { __testSetBackend } from "./src/backend";
import { __testOverrideGetClient } from "./src/backend/api/client";
import { setConfiguredBackendMode } from "./src/backend/backend-mode";
import { FakeHeadlessBackend } from "./src/backend/dev/fake-headless-backend";
import { createAssistantMessageStream } from "./src/backend/dev/headless-turn-executor";
import { App } from "./src/cli/App";
import { settingsManager } from "./src/settings-manager";
import { isQueueBridgeConnected } from "./src/utils/message-queue-bridge";

class TuiOut extends Writable {
  columns = 100;
  rows = 30;
  isTTY = true;
  override _write(_chunk, _enc, cb) {
    cb();
  }
}

const stdin = new Readable({ read() {} });
stdin.isTTY = true;
stdin.setRawMode = () => stdin;
stdin.ref = () => stdin;
stdin.unref = () => stdin;

await settingsManager.reset();
await settingsManager.initialize();
const agentId = process.env.TEST_AGENT_ID;
const memoryDir = process.env.TEST_MEMORY_DIR;
const hangUrl = process.env.TEST_HANG_URL;
settingsManager.setMemfsEnabled(agentId, true);
__testOverrideGetClient(async () => ({ apiKey: "test-token" }));
globalThis.fetch = async (input) => {
  if (String(input).endsWith("/repositories")) {
    return Response.json({ repositories: [] });
  }
  throw new Error("Unexpected fetch: " + String(input));
};

let turns = 0;
const turnTimestamps = [];
const backend = new FakeHeadlessBackend(agentId, {
  async execute() {
    turns += 1;
    turnTimestamps.push(Date.now());
    if (turns === 1) {
      writeFileSync(join(memoryDir, "pending.md"), "pending\\n", "utf8");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Memory Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Memory Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      };
      execFileSync("git", ["-c", "commit.gpgsign=false", "add", "pending.md"], { cwd: memoryDir, env: gitEnv });
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "pending memory commit"], { cwd: memoryDir, env: gitEnv });
      execFileSync("git", ["remote", "set-url", "origin", hangUrl], { cwd: memoryDir, env: gitEnv });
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

const agentState = await backend.retrieveAgent(agentId);
const conversation = await backend.createConversation({ agent_id: agentId });
const instance = render(
  createElement(App, {
    agentId,
    agentState,
    conversationId: conversation.id,
    modsDisabled: true,
    systemInfoReminderEnabled: false,
  }),
  {
    stdout: new TuiOut(),
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  },
);

const waitFor = async (predicate, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!predicate()) throw new Error("Timed out waiting for " + label);
};

const submit = async (text) => {
  await new Promise((r) => setTimeout(r, 150));
  stdin.push(text);
  await new Promise((r) => setTimeout(r, 50));
  stdin.push("\\r");
};

await waitFor(isQueueBridgeConnected, "queue bridge", 10000);
await waitFor(
  () =>
    existsSync(join(memoryDir, ".git", "hooks", "pre-commit")) &&
    !existsSync(join(memoryDir, ".git", "letta-memory-operation.lock")),
  "startup pullMemory completion",
  15000,
);
await submit("first turn");
await waitFor(() => turns === 1, "first turn", 10000);
await new Promise((r) => setTimeout(r, 8500));
await submit("second turn");
await waitFor(() => turns === 2, "second turn", 10000);

instance.unmount();
instance.cleanup();
writeFileSync(
  process.env.TEST_RESULT_PATH,
  JSON.stringify({ turns, deltaMs: turnTimestamps[1] - turnTimestamps[0] }),
  "utf8",
);
process.exit(0);
`;

const TUI_FAILURE_FIXTURE = `
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { Readable, Writable } from "node:stream";
import { render } from "ink";
import { __testSetBackend } from "./src/backend";
import { __testOverrideGetClient } from "./src/backend/api/client";
import { setConfiguredBackendMode } from "./src/backend/backend-mode";
import { FakeHeadlessBackend } from "./src/backend/dev/fake-headless-backend";
import { createAssistantMessageStream } from "./src/backend/dev/headless-turn-executor";
import { App } from "./src/cli/App";
import { settingsManager } from "./src/settings-manager";
import { isQueueBridgeConnected } from "./src/utils/message-queue-bridge";

let rendered = "";
class TuiOut extends Writable {
  columns = 120;
  rows = 30;
  isTTY = true;
  override _write(chunk, _enc, cb) {
    rendered += chunk.toString("utf8");
    cb();
  }
}

const stdin = new Readable({ read() {} });
stdin.isTTY = true;
stdin.setRawMode = () => stdin;
stdin.ref = () => stdin;
stdin.unref = () => stdin;

await settingsManager.reset();
await settingsManager.initialize();
const agentId = process.env.TEST_AGENT_ID;
const memoryDir = process.env.TEST_MEMORY_DIR;
const remoteDir = process.env.TEST_REMOTE_DIR;
const hookPath = join(remoteDir, "hooks", "pre-receive");
const countPath = join(remoteDir, "pre-receive-count");
settingsManager.setMemfsEnabled(agentId, true);
__testOverrideGetClient(async () => ({ apiKey: "test-token" }));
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
    "#!/bin/sh\\necho x >> \\"" + countPath.replace(/\\\\/g, "/") + "\\"\\necho \\"" + token + "\\" >&2\\nexit 1\\n",
    "utf8",
  );
  chmodSync(hookPath, 0o755);
};

const commitMemoryFile = (name, content) => {
  writeFileSync(join(memoryDir, name), content, "utf8");
  execFileSync("git", ["-c", "commit.gpgsign=false", "add", name], { cwd: memoryDir, env: gitEnv });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "update " + name], { cwd: memoryDir, env: gitEnv });
};

const revParse = (cwd, ref) =>
  execFileSync("git", ["rev-parse", ref], { cwd, env: gitEnv, encoding: "utf8" }).trim();

const hookCount = () =>
  existsSync(countPath)
    ? readFileSync(countPath, "utf8").trim().split("\\n").filter(Boolean).length
    : 0;

let turns = 0;
const requestPayloads = [];
const backend = new FakeHeadlessBackend(agentId, {
  async execute(input) {
    turns += 1;
    requestPayloads.push(JSON.stringify(input.body));
    if (turns === 1) {
      commitMemoryFile("turn-1.md", "pending turn 1\\n");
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

const agentState = await backend.retrieveAgent(agentId);
const conversation = await backend.createConversation({ agent_id: agentId });
const instance = render(
  createElement(App, {
    agentId,
    agentState,
    conversationId: conversation.id,
    modsDisabled: true,
    systemInfoReminderEnabled: false,
  }),
  {
    stdout: new TuiOut(),
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  },
);

const waitFor = async (predicate, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!predicate()) throw new Error("Timed out waiting for " + label);
};

const submit = async (text) => {
  await new Promise((r) => setTimeout(r, 150));
  stdin.push(text);
  await new Promise((r) => setTimeout(r, 50));
  stdin.push("\\r");
};

await waitFor(isQueueBridgeConnected, "queue bridge", 10000);
await waitFor(
  () =>
    existsSync(join(memoryDir, ".git", "hooks", "pre-commit")) &&
    !existsSync(join(memoryDir, ".git", "letta-memory-operation.lock")),
  "startup pullMemory completion",
  15000,
);

await submit("turn 1");
await waitFor(() => rendered.includes("hook-reject-turn-1"), "turn 1 warning", 10000);

await submit("turn 2");
await waitFor(() => turns === 2 && hookCount() >= 2, "turn 2 rejected push", 10000);
await new Promise((r) => setTimeout(r, 200));

await submit("turn 3");
await waitFor(
  () => turns === 3 && revParse(remoteDir, "main") === revParse(memoryDir, "HEAD"),
  "turn 3 recovery push",
  10000,
);

await submit("turn 4");
await waitFor(() => rendered.includes("hook-reject-turn-4"), "turn 4 warning after recovery", 10000);

instance.unmount();
instance.cleanup();
writeFileSync(
  process.env.TEST_RESULT_PATH,
  JSON.stringify({ turns, rendered, requestPayloads }),
  "utf8",
);
process.exit(0);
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

afterEach(() => {
  backgroundTasks.clear();
});

describe("TUI memory sync waiting and exit behavior", () => {
  test("prepareSessionExit returns immediately without cancelling or waiting on a running memory repair", async () => {
    const controller = new AbortController();
    backgroundTasks.set("tui-memory-repair", {
      description: "Repair memory Git conflict",
      subagentType: "memory",
      subagentId: "tui-memory-repair",
      status: "running",
      outputFile: "",
      startTime: new Date(),
      runtimeScope: { agentId: AGENT_ID, conversationId: "conv-1" },
      abortController: controller,
      completion: new Promise<void>(() => {}),
    });

    const startedAt = Date.now();
    await prepareSessionExit("conv-1");

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(controller.signal.aborted).toBe(false);
  });

  test("TUI post-turn sync caps a hanging remote at 8 seconds so the next turn proceeds", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-tui-memory-sync-"));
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
      const remote = join(home, "remote.git");
      const memoryDir = join(home, ".letta", "agents", AGENT_ID, "memory");
      mkdirSync(memoryDir, { recursive: true });
      git(home, ["init", "--bare", remote]);
      git(memoryDir, ["init", "-b", "main"]);
      writeFileSync(join(memoryDir, "note.md"), "base\n", "utf8");
      git(memoryDir, ["add", "note.md"]);
      git(memoryDir, ["commit", "-m", "initial"]);
      git(memoryDir, ["remote", "add", "origin", remote]);
      git(memoryDir, ["push", "-u", "origin", "main"]);

      const resultPath = join(home, "tui-result.json");
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          TUI_FIXTURE,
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
            TEST_HANG_URL: `http://127.0.0.1:${address.port}/repo.git`,
            TEST_RESULT_PATH: resultPath,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });

      expect(exitCode, stdout + stderr).toBe(0);
      expect(pushRequests).toBeGreaterThanOrEqual(1);
      const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
        turns: number;
        deltaMs: number;
      };
      expect(parsed.turns).toBe(2);
      expect(parsed.deltaMs).toBeLessThan(20_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
      await removeTestDir(home);
      expect(existsSync(home)).toBe(false);
    }
  }, 30_000);

  test("TUI surfaces push_failed once per failing state without injecting agent reminders and clears after recovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-tui-memory-warn-"));
    try {
      const remote = join(home, "remote.git");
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

      const resultPath = join(home, "tui-warning-result.json");
      const child = spawn(
        process.execPath,
        [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "--eval",
          TUI_FAILURE_FIXTURE,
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
            TEST_RESULT_PATH: resultPath,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });

      expect(exitCode, stdout + stderr).toBe(0);
      const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
        turns: number;
        rendered: string;
        requestPayloads: string[];
      };
      expect(parsed.turns).toBe(4);
      expect(parsed.rendered).toContain("push_failed");
      expect(parsed.rendered).toContain("hook-reject-turn-1");
      expect(parsed.rendered).not.toContain("hook-reject-turn-2");
      expect(parsed.rendered).toContain("hook-reject-turn-4");
      expect(parsed.rendered).not.toContain("<system-reminder>");
      for (const payload of parsed.requestPayloads) {
        expect(payload).not.toContain("push_failed");
        expect(payload).not.toContain("MEMORY SYNC");
        expect(payload).not.toContain("hook-reject-turn-1");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
