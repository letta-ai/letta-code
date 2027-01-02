import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepositoryMountDir } from "@/agent/memory-git";
import { __testSetBackend, type Backend } from "@/backend";
import { settingsManager } from "@/settings-manager";
import type { StreamDeltaMessage } from "@/types/protocol_v2";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { runListenerTurnCleanup } from "./turn-cleanup";

const AGENT_ID = `agent-${randomUUID()}`;
const REPOSITORY_NAME = "shared-notes";
const originalFetch = globalThis.fetch;
const originalMemfsBaseUrl = process.env.LETTA_MEMFS_BASE_URL;
const originalApiKey = process.env.LETTA_API_KEY;
const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function configureIdentity(repo: string): void {
  git(repo, ["config", "user.name", "Shared Memory E2E"]);
  git(repo, ["config", "user.email", "shared-memory-e2e@letta.com"]);
}

beforeAll(async () => {
  process.env.LETTA_API_KEY = "shared-memory-post-turn-e2e-token";
  await settingsManager.initialize();
  globalThis.fetch = mock(async (input) => {
    const url = String(input);
    if (url.includes(`/v1/agents/${AGENT_ID}/repositories`)) {
      return Response.json({
        repositories: [
          {
            id: "repo-shared-notes",
            name: REPOSITORY_NAME,
            is_primary: false,
            permissions: "read_write",
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch in shared-memory E2E: ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  if (originalMemfsBaseUrl === undefined) {
    delete process.env.LETTA_MEMFS_BASE_URL;
  } else {
    process.env.LETTA_MEMFS_BASE_URL = originalMemfsBaseUrl;
  }
  __testSetBackend(null);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) {
    delete process.env.LETTA_API_KEY;
  } else {
    process.env.LETTA_API_KEY = originalApiKey;
  }
  await settingsManager.reset();
});

test("listener cleanup warns once for a rejected shared-memory push and retries after recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "sm-"));
  tempDirs.push(root);
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const mount = getRepositoryMountDir(AGENT_ID, REPOSITORY_NAME);
  tempDirs.push(dirname(mount));

  mkdirSync(seed, { recursive: true });
  git(root, ["init", "--bare", remote]);
  git(seed, ["init", "--initial-branch=main"]);
  configureIdentity(seed);
  writeFileSync(join(seed, "MEMORY.md"), "# Shared memory\n", "utf8");
  git(seed, ["add", "MEMORY.md"]);
  git(seed, ["commit", "-m", "initialize shared memory"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  mkdirSync(join(mount, ".."), { recursive: true });
  git(root, ["clone", remote, mount]);
  configureIdentity(mount);
  writeFileSync(
    join(mount, "turn-note.md"),
    "committed during the turn\n",
    "utf8",
  );
  git(mount, ["add", "turn-note.md"]);
  git(mount, ["commit", "-m", "record completed turn"]);
  const localSha = git(mount, ["rev-parse", "HEAD"]);
  const remoteShaBefore = git(remote, ["rev-parse", "main"]);

  __testSetBackend({
    capabilities: {
      remoteMemfs: true,
      localMemfs: false,
    },
  } as unknown as Backend);
  process.env.LETTA_MEMFS_BASE_URL = root;
  git(mount, [
    "remote",
    "set-url",
    "origin",
    join(root, "v1", "git", AGENT_ID, "repositories", `${REPOSITORY_NAME}.git`),
  ]);
  mkdirSync(join(root, "v1", "git", AGENT_ID, "repositories"), {
    recursive: true,
  });
  git(root, [
    "clone",
    "--bare",
    remote,
    join(root, "v1", "git", AGENT_ID, "repositories", `${REPOSITORY_NAME}.git`),
  ]);

  const listener = createRuntime();
  const warnings: StreamDeltaMessage[] = [];
  listener.transport = {
    kind: "runtime",
    bufferedAmount: 0,
    isOpen: () => true,
    send(payload: string) {
      const message = JSON.parse(payload);
      if (
        message.type === "stream_delta" &&
        message.delta.message_type === "status" &&
        message.delta.level === "warning"
      ) {
        warnings.push(message);
      }
    },
  };
  const runtime = getOrCreateScopedRuntime(listener, AGENT_ID, "conv-e2e");
  const cleanup = () =>
    runListenerTurnCleanup({
      runtime,
      agentId: AGENT_ID,
      normalizedAgentId: AGENT_ID,
      conversationId: "conv-e2e",
      finalized: true,
    });

  const postTurnRemote = join(
    root,
    "v1",
    "git",
    AGENT_ID,
    "repositories",
    `${REPOSITORY_NAME}.git`,
  );
  const hook = join(postTurnRemote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await cleanup();
  await cleanup();
  expect(git(postTurnRemote, ["rev-parse", "main"])).toBe(remoteShaBefore);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    runtime: { agent_id: AGENT_ID, conversation_id: "conv-e2e" },
    delta: { message: expect.stringContaining(REPOSITORY_NAME) },
  });

  rmSync(hook);
  await cleanup();
  expect(warnings).toHaveLength(1);
  expect(remoteShaBefore).not.toBe(localSha);
  expect(git(postTurnRemote, ["rev-parse", "main"])).toBe(localSha);
  expect(git(mount, ["rev-list", "--count", "@{u}..HEAD"])).toBe("0");
});
