import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { __testSetBackend, type Backend } from "@/backend";
import { buildSharedReminderParts } from "@/reminders/engine";
import { settingsManager } from "@/settings-manager";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { runListenerTurnCleanup } from "./turn-cleanup";

const root = mkdtempSync(join(tmpdir(), "memory-update-e2e-"));
const originalEnv = {
  HOME: process.env.HOME,
  LETTA_API_KEY: process.env.LETTA_API_KEY,
  LETTA_MEMFS_BASE_URL: process.env.LETTA_MEMFS_BASE_URL,
};
const originalFetch = globalThis.fetch;

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Memory test",
      "-c",
      "user.email=test@example.com",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

beforeAll(async () => {
  process.env.HOME = root;
  process.env.LETTA_API_KEY = "memory-update-test-token";
  process.env.LETTA_MEMFS_BASE_URL = root;
  await settingsManager.reset();
  await settingsManager.initialize();
  __testSetBackend({
    capabilities: { remoteMemfs: true, localMemfs: false },
    listConversationMessages: async () => ({ getPaginatedItems: () => [] }),
  } as unknown as Backend);
  globalThis.fetch = (async (input) => {
    if (String(input).endsWith("/repositories")) {
      return Response.json({ repositories: [] });
    }
    throw new Error(`Unexpected fetch: ${String(input)}`);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  __testSetBackend(null);
  await settingsManager.reset();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await removeTestDirWithLockRetry(root);
});

function setupAgent() {
  const agentId = `agent-${crypto.randomUUID()}`;
  const remote = join(root, "v1", "git", agentId, "state.git");
  const memoryDir = getScopedMemoryFilesystemRoot(agentId);
  mkdirSync(dirname(remote), { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  git(root, ["init", "--bare", remote]);
  git(memoryDir, ["init", "--initial-branch=main"]);
  writeFileSync(join(memoryDir, "MEMORY.md"), "# Memory\n");
  git(memoryDir, ["add", "MEMORY.md"]);
  git(memoryDir, ["commit", "-m", "Initialize"]);
  git(memoryDir, ["remote", "add", "origin", remote]);
  git(memoryDir, ["push", "-u", "origin", "main"]);
  settingsManager.setMemfsEnabled(agentId, true);

  const updates: { message: Record<string, unknown>; remoteSha: string }[] = [];
  const listener = createRuntime();
  listener.transport = {
    kind: "runtime",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => {
      const message = JSON.parse(payload);
      if (message.type === "memory_updated") {
        updates.push({
          message,
          remoteSha: git(remote, ["rev-parse", "main"]),
        });
      }
    },
  };
  const runtime = getOrCreateScopedRuntime(listener, agentId, "conv-picture");
  const cleanup = (finalized = true) =>
    runListenerTurnCleanup({
      runtime,
      agentId,
      normalizedAgentId: agentId,
      conversationId: "conv-picture",
      finalized,
    });
  const commitPicture = (dir = memoryDir) => {
    writeFileSync(join(dir, "profile.png"), Buffer.from("picture bytes"));
    git(dir, ["add", "profile.png"]);
    git(dir, ["commit", "-m", "Change profile picture"]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  return {
    remote,
    memoryDir,
    agentId,
    updates,
    cleanup,
    commitPicture,
    listener,
    runtime,
  };
}

test("dirty memory survives cleanup without entering the next model request", async () => {
  const { memoryDir, agentId, runtime, cleanup, updates } = setupAgent();
  writeFileSync(join(memoryDir, "MEMORY.md"), "# Uncommitted memory\n");

  for (const mode of [
    "listen",
    "interactive",
    "headless-one-shot",
    "headless-bidirectional",
  ] as const) {
    await cleanup();
    const parts = await buildSharedReminderParts({
      mode,
      agent: { id: agentId, name: null },
      state: runtime.reminderState,
      systemInfoReminderEnabled: false,
      skillSources: [],
    });
    expect(JSON.stringify(parts)).not.toContain("MEMORY COMMIT NEEDED");
  }
  expect(git(memoryDir, ["status", "--porcelain"])).toContain("M MEMORY.md");
  expect(updates).toEqual([]);
});

test("a direct profile picture commit notifies its conversation after the push", async () => {
  const { remote, agentId, updates, cleanup, commitPicture } = setupAgent();
  const sha = commitPicture();
  expect(git(remote, ["rev-parse", "main"])).not.toBe(sha);
  expect(updates).toEqual([]);

  await cleanup();

  expect(updates).toEqual([
    {
      remoteSha: sha,
      message: expect.objectContaining({
        type: "memory_updated",
        affected_paths: ["*"],
        runtime: { agent_id: agentId, conversation_id: "conv-picture" },
        timestamp: expect.any(Number),
      }),
    },
  ]);

  await cleanup();
  expect(updates).toHaveLength(1);
});

test("a rejected push does not tell the UI that memory changed", async () => {
  const { remote, updates, cleanup, commitPicture } = setupAgent();
  const oldSha = git(remote, ["rev-parse", "main"]);
  commitPicture();
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });

  await cleanup();

  expect(git(remote, ["rev-parse", "main"])).toBe(oldSha);
  expect(updates).toEqual([]);
});

test("an unfinished turn neither pushes nor notifies", async () => {
  const { remote, updates, cleanup, commitPicture } = setupAgent();
  const oldSha = git(remote, ["rev-parse", "main"]);
  commitPicture();

  await cleanup(false);

  expect(git(remote, ["rev-parse", "main"])).toBe(oldSha);
  expect(updates).toEqual([]);
});

test("diverged non-overlapping remote commits integrate in a worktree and emit memory_updated", async () => {
  const { remote, memoryDir, updates, cleanup, commitPicture } = setupAgent();
  const other = mkdtempSync(join(root, "other-clone-"));
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["clone", remote, other]);
  writeFileSync(join(other, "remote-note.md"), "from remote\n");
  git(other, ["add", "remote-note.md"]);
  git(other, ["commit", "-m", "Remote update"]);
  git(other, ["push", "origin", "main"]);

  const localSha = commitPicture();

  await cleanup();

  expect(
    readFileSync(join(memoryDir, "remote-note.md"), "utf8").replace(
      /\r\n/g,
      "\n",
    ),
  ).toBe("from remote\n");
  expect(git(memoryDir, ["rev-parse", "HEAD^1"])).toBe(localSha);
  expect(git(remote, ["rev-parse", "main"])).toBe(
    git(memoryDir, ["rev-parse", "HEAD"]),
  );
  expect(git(memoryDir, ["status", "--porcelain"])).toBe("");
  expect(updates).toHaveLength(1);
});

test("a hanging remote caps listener turn cleanup at 8 seconds while the lock skips overlapping syncs", async () => {
  const { memoryDir, updates, cleanup, commitPicture } = setupAgent();
  commitPicture();

  let pushRequests = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req, _res) => {
    if (req.url?.includes("git-receive-pack")) pushRequests += 1;
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    git(memoryDir, [
      "remote",
      "set-url",
      "origin",
      `http://127.0.0.1:${address.port}/repo.git`,
    ]);

    const startedAt = Date.now();
    await cleanup();
    const firstElapsedMs = Date.now() - startedAt;

    expect(pushRequests).toBeGreaterThanOrEqual(1);
    expect(firstElapsedMs).toBeGreaterThanOrEqual(7_000);
    expect(firstElapsedMs).toBeLessThan(15_000);
    expect(updates).toEqual([]);

    const secondStart = Date.now();
    await cleanup();
    expect(Date.now() - secondStart).toBeLessThan(2_000);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 25_000);
