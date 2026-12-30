import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { __testSetBackend, type Backend } from "@/backend";
import { buildSharedReminderParts } from "@/reminders/engine";
import { settingsManager } from "@/settings-manager";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";
import * as task from "@/tools/impl/task";
import type { StreamDeltaMessage } from "@/types/protocol_v2";
import {
  getOrCreateProcessTransport,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import {
  closeOutboundTransportQueue,
  enqueueOutboundFrame,
  getOutboundQueueStats,
  OUTBOUND_QUEUE_LIMITS,
} from "./outbound-wire";
import type { ListenerTransport } from "./transport";
import { runListenerTurnCleanup } from "./turn-cleanup";
import { wireScopeKey } from "./wire-payload";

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

function setupAgent(isOpen = () => true) {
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
  const warnings: StreamDeltaMessage[] = [];
  const loopErrors: StreamDeltaMessage[] = [];
  const listener = createRuntime();
  const transport = {
    kind: "runtime" as const,
    bufferedAmount: 0,
    isOpen,
    send: (payload: string) => {
      const message = JSON.parse(payload);
      if (
        message.type === "stream_delta" &&
        message.delta.message_type === "status" &&
        message.delta.level === "warning"
      ) {
        warnings.push(message);
      }
      if (
        message.type === "stream_delta" &&
        message.delta.message_type === "loop_error"
      ) {
        loopErrors.push(message);
      }
      if (message.type === "memory_updated") {
        updates.push({
          message,
          remoteSha: git(remote, ["rev-parse", "main"]),
        });
      }
    },
  };
  listener.transport = transport;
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
    warnings,
    loopErrors,
    transport,
    cleanup,
    commitPicture,
    listener,
    runtime,
  };
}

test("dirty memory survives cleanup without entering the next model request", async () => {
  const { memoryDir, agentId, runtime, cleanup, updates, warnings } =
    setupAgent();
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
  expect(warnings).toEqual([]);
});

test("a rejected push warns once in the originating conversation without reporting a memory update", async () => {
  const { remote, agentId, updates, warnings, cleanup, commitPicture } =
    setupAgent();
  const oldSha = git(remote, ["rev-parse", "main"]);
  commitPicture();
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });

  await cleanup();
  await cleanup();

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    runtime: { agent_id: agentId, conversation_id: "conv-picture" },
    delta: { message: expect.stringContaining("push_failed") },
  });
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

function connectClient(
  listener: ReturnType<typeof createRuntime>,
  connectionId: string,
  transport: ReturnType<typeof setupAgent>["transport"],
) {
  openListenerConnection({
    runtime: listener,
    connectionId,
    writer: transport,
    options: {
      connectionId,
      wsUrl: "ws://localhost",
      deviceId: "device",
      connectionName: "client",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    },
  });
  markListenerConnectionInitialized(listener, connectionId);
}

test("branch warnings wait for a connected subscriber and reset on clean sync", async () => {
  let open = false;
  const { agentId, listener, transport, memoryDir, cleanup, warnings } =
    setupAgent(() => open);
  git(memoryDir, ["checkout", "-b", "pending"]);
  await cleanup();
  expect(warnings).toHaveLength(0);

  open = true;
  connectClient(listener, "client", transport);
  subscribeListenerConnection(listener, "client", {
    agent_id: agentId,
    conversation_id: "conv-other",
  });
  await cleanup();
  expect(warnings).toHaveLength(0);

  subscribeListenerConnection(listener, "client", {
    agent_id: agentId,
    conversation_id: "conv-picture",
  });
  await cleanup();
  await cleanup();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.delta).toMatchObject({
    message: expect.stringContaining("blocked"),
  });

  git(memoryDir, ["checkout", "main"]);
  await cleanup();
  expect(warnings).toHaveLength(1);
  git(memoryDir, ["checkout", "pending"]);
  await cleanup();
  expect(warnings).toHaveLength(2);
});

function pushRemoteEdit(remote: string) {
  const other = mkdtempSync(join(root, "other-clone-"));
  git(root, ["clone", "-b", "main", remote, other]);
  writeFileSync(join(other, "MEMORY.md"), "remote edit\n");
  git(other, ["commit", "-am", "Remote edit"]);
  git(other, ["push", "origin", "main"]);
  return git(other, ["rev-parse", "HEAD"]);
}

test("diverged memory with an overlapping unstaged edit warns once and preserves both histories", async () => {
  const { remote, memoryDir, cleanup, warnings, commitPicture, updates } =
    setupAgent();
  const remoteSha = pushRemoteEdit(remote);
  const localSha = commitPicture();
  const file = join(memoryDir, "MEMORY.md");
  writeFileSync(file, "pending edit\n");

  await cleanup();
  await cleanup();

  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.delta).toMatchObject({
    message: expect.stringContaining("blocked"),
  });
  expect(updates).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe("pending edit\n");
  expect(git(memoryDir, ["rev-parse", "HEAD"])).toBe(localSha);
  expect(git(remote, ["rev-parse", "main"])).toBe(remoteSha);
});

async function startConflictedRepair() {
  const fixture = setupAgent();
  const { remote, memoryDir, cleanup, warnings } = fixture;
  pushRemoteEdit(remote);
  const file = join(memoryDir, "MEMORY.md");
  writeFileSync(file, "local edit\n");
  git(memoryDir, ["commit", "-am", "Local edit"]);
  writeFileSync(file, "pending edit\n");

  const spawn = spyOn(task, "spawnBackgroundSubagentTask").mockReturnValue({
    taskId: "repair",
    subagentId: "repair",
    outputFile: "unused",
  });
  try {
    await cleanup();
    expect(warnings).toHaveLength(0);
    const complete = spawn.mock.calls[0]?.[0].onComplete;
    if (!complete) throw new Error("Expected a background repair");
    return { ...fixture, file, complete };
  } finally {
    spawn.mockRestore();
  }
}

test("unresolved background repair warns immediately and the next turn suppresses the same conflict", async () => {
  const { cleanup, warnings, file, complete } = await startConflictedRepair();
  await complete({ success: true });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.delta).toMatchObject({
    message: expect.stringContaining("repair_gave_up"),
  });
  await cleanup();
  expect(warnings).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toBe("pending edit\n");
});

function holdQueue(
  {
    transport,
    agentId,
    runtime,
  }: Pick<ReturnType<typeof setupAgent>, "agentId" | "runtime"> & {
    transport: ListenerTransport;
  },
  bytes = 1,
) {
  return enqueueOutboundFrame(transport, {
    typeLabel: "stream_delta",
    frameClass: "critical",
    scope: wireScopeKey({
      agent_id: agentId,
      conversation_id: runtime.conversationId,
    }),
    bytes,
    ready: new Promise<boolean>(() => {}),
    build: () => null,
  });
}

test("a late repair warning at capacity keeps the socket open and the next turn active, then retries", async () => {
  const fixture = await startConflictedRepair();
  const { runtime, complete, cleanup, loopErrors, warnings } = fixture;
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: root,
  });
  const socket = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send: fixture.transport.send,
    terminate() {
      this.readyState = WebSocket.CLOSED;
    },
  };
  const transport = socket as unknown as WebSocket;
  fixture.listener.transport = transport;
  const { TOTAL_BYTES, CONTROL_RESERVE, FAILURE_RESERVE } =
    OUTBOUND_QUEUE_LIMITS;
  const blocker = holdQueue(
    { ...fixture, transport },
    TOTAL_BYTES - CONTROL_RESERVE - FAILURE_RESERVE,
  );
  expect(blocker.accepted).toBe(true);
  await complete({ success: true });
  expect(socket.readyState).toBe(WebSocket.OPEN);
  expect(getOutboundQueueStats(transport).queuedFrames).toBe(1);
  blocker.cancel();
  expect(loopErrors).toEqual([]);
  expect(lease.signal.aborted).toBe(false);
  expect(runtime.turnLifecycle.kind).toBe("active");
  expect(warnings).toHaveLength(0);
  runtime.turnLifecycle.finish(lease, "end_turn");
  await cleanup();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.delta).toMatchObject({
    message: expect.stringContaining("repair_gave_up"),
  });
});

test("a buffered warning dropped on disconnect is retried on the next sync", async () => {
  const fixture = setupAgent();
  const { memoryDir, listener, transport, cleanup, warnings } = fixture;
  git(memoryDir, ["checkout", "-b", "pending"]);
  holdQueue(fixture);
  await cleanup();
  expect(getOutboundQueueStats(transport).queuedFrames).toBeGreaterThan(1);
  expect(warnings).toHaveLength(0);
  closeOutboundTransportQueue(transport);
  listener.transport = { ...transport };
  await cleanup();
  expect(warnings).toHaveLength(1);
});

test("a late drop cannot clear a recurring branch warning delivered after recovery", async () => {
  const fixture = setupAgent();
  const { memoryDir, listener, transport, cleanup, warnings } = fixture;
  git(memoryDir, ["checkout", "-b", "pending"]);
  holdQueue(fixture);
  await cleanup();
  listener.transport = { ...transport };
  git(memoryDir, ["checkout", "main"]);
  await cleanup();
  git(memoryDir, ["checkout", "pending"]);
  await cleanup();
  expect(warnings).toHaveLength(1);
  closeOutboundTransportQueue(transport);
  await cleanup();
  expect(warnings).toHaveLength(1);
});

test("a warning sent to one subscriber stays suppressed when another drops it", async () => {
  const fixture = setupAgent();
  const { agentId, listener, memoryDir, transport, cleanup, warnings } =
    fixture;
  git(memoryDir, ["checkout", "-b", "pending"]);
  const peer = { ...transport };
  getOrCreateProcessTransport(listener);
  for (const [id, writer] of [
    ["first", transport],
    ["second", peer],
  ] as const) {
    connectClient(listener, id, writer);
    subscribeListenerConnection(listener, id, {
      agent_id: agentId,
      conversation_id: "conv-picture",
    });
  }
  holdQueue(fixture);
  const blocker = holdQueue({ ...fixture, transport: peer });
  await cleanup();
  expect(warnings).toHaveLength(0);
  closeOutboundTransportQueue(transport);
  blocker.cancel();
  expect(warnings).toHaveLength(1);
  await cleanup();
  expect(warnings).toHaveLength(1);
});
