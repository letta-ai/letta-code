import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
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

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENT_ID = "agent-tui-memory-sync-test";

const TUI_FIXTURE = `
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMemoryOperationPath } from "@/agent/memory-operation";
import { __testSetBackend } from "@/backend";
import { __testOverrideGetClient } from "@/backend/api/client";
import { setConfiguredBackendMode } from "@/backend/backend-mode";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { createAssistantMessageStream } from "@/backend/dev/headless-turn-executor";
import { openEmbeddedTerminal } from "@/cli/app/embedded-terminal";
import { settingsManager } from "@/settings-manager";
import { backgroundTasks } from "@/tools/impl/process_manager";

await settingsManager.reset();
await settingsManager.initialize();
const agentId = process.env.TEST_AGENT_ID;
const memoryDir = process.env.TEST_MEMORY_DIR;
const hangUrl = process.env.TEST_HANG_URL;
const memoryOperationPath = await getMemoryOperationPath(memoryDir);
settingsManager.setMemfsEnabled(agentId, true);
__testOverrideGetClient(async () => ({ apiKey: "test-token" }));
globalThis.fetch = async (input) => {
  if (String(input).endsWith("/repositories")) {
    return Response.json({ repositories: [] });
  }
  throw new Error("Unexpected fetch: " + String(input));
};

let turns = 0;
const backend = new FakeHeadlessBackend(agentId, {
  async execute() {
    turns += 1;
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

const conversation = await backend.createConversation({ agent_id: agentId });
const terminal = await openEmbeddedTerminal(
  agentId,
  conversation.id,
  false,
  new AbortController().signal,
  () => {},
);
const reading = terminal.store.connect();

const waitFor = async (predicate, label, timeoutMs = 25_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!predicate()) throw new Error("Timed out waiting for " + label);
};

await waitFor(() => terminal.store.snapshot().status === "online", "terminal connection");
await terminal.store.send("first turn");
await waitFor(() => existsSync(process.env.TEST_PUSH_STARTED_PATH), "post-turn push");
await terminal.store.send("second turn");
await waitFor(() => turns === 2, "second turn during the hanging push");

const controller = new AbortController();
backgroundTasks.set("tui-memory-repair", {
  description: "Repair memory Git conflict",
  subagentType: "memory",
  subagentId: "tui-memory-repair",
  status: "running",
  outputFile: "",
  startTime: new Date(),
  runtimeScope: { agentId, conversationId: conversation.id },
  abortController: controller,
  completion: new Promise(() => {}),
});

await terminal.close();
await reading;
writeFileSync(
  process.env.TEST_RESULT_PATH,
  JSON.stringify({
    turns,
    repairAborted: controller.signal.aborted,
    pushInFlight: existsSync(memoryOperationPath),
  }),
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

describe("TUI memory sync waiting and exit behavior", () => {
  test("the embedded terminal advances after a bounded memory push and closes with a repair in flight", async () => {
    const home = mkdtempSync(join(tmpdir(), "letta-tui-memory-sync-"));
    const sockets = new Set<import("node:net").Socket>();
    const pushStartedPath = join(home, "push-started");
    const server = createServer((req, _res) => {
      if (req.url?.includes("git-receive-pack")) {
        writeFileSync(pushStartedPath, "");
      }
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
            TEST_PUSH_STARTED_PATH: pushStartedPath,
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

      const exitCode = await new Promise<number | null>(
        (resolveExit, rejectExit) => {
          const watchdog = setTimeout(() => child.kill(), 85_000);
          child.once("error", (error) => {
            clearTimeout(watchdog);
            rejectExit(error);
          });
          child.once("close", (code) => {
            clearTimeout(watchdog);
            resolveExit(code);
          });
        },
      );

      expect(exitCode, stdout + stderr).toBe(0);
      const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
        turns: number;
        repairAborted: boolean;
        pushInFlight: boolean;
      };
      expect(parsed.turns).toBe(2);
      expect(parsed.repairAborted).toBe(false);
      expect(parsed.pushInFlight).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});
