import { expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMFS_DISABLED_TAG } from "@/agent/agent-tags";
import { DeterministicPongExecutor } from "@/backend/dev/headless-turn-executor";
import { SANDBOX_READONLY_MEMORY_ENV } from "@/sandbox/spec";
import { settingsManager } from "@/settings-manager";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import * as processRunner from "@/utils/bounded-process";
import { LocalBackend } from "./local-backend";
import { compileLocalSystemPrompt } from "./system-prompt-compilation";

test.each(["Start {CORE_MEMORY} middle {CORE_MEMORY} end", "Start"])(
  "preserves literal memory when compiling %s",
  async (system) => {
    const repo = createTempGitRepo();
    try {
      const memory = "Patterns $$ $& $` $'";
      await writeFile(join(repo.dir, "MEMORY.md"), memory);
      repo.git("add", "MEMORY.md");
      repo.git("commit", "-qm", "add memory");
      const { content, coreMemory } = await compileLocalSystemPrompt({
        memoryDir: repo.dir,
        conversationId: "conversation",
        agent: {
          id: "agent",
          name: "test",
          system,
          tags: [],
          model: "",
          model_settings: {},
        },
      });
      expect(coreMemory).toContain(memory);
      expect(content).toBe(
        system === "Start"
          ? `Start\n\n${coreMemory}`
          : `Start ${coreMemory} middle ${coreMemory} end`,
      );
    } finally {
      repo.cleanup();
    }
  },
);

test("a prompt reads one committed revision while its memory checkout advances", async () => {
  const repo = createTempGitRepo();
  const file = join(repo.dir, "MEMORY.md");
  const run = processRunner.execBounded;
  const advance = spyOn(processRunner, "execBounded").mockImplementation(
    async (command, args, options) => {
      const result = await run(command, args, options);
      if (options.cwd === repo.dir && args.includes("rev-parse")) {
        await writeFile(file, "# Replacement index\n");
        repo.git("commit", "-qam", "replace index");
      }
      return result;
    },
  );
  try {
    await writeFile(file, "# Original index\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "original index");
    const revision = repo.git("rev-parse", "HEAD");
    const compiled = await compileLocalSystemPrompt({
      memoryDir: repo.dir,
      conversationId: "conversation",
      agent: {
        id: "agent",
        name: "test",
        system: "{CORE_MEMORY}",
        tags: [],
        model: "",
        model_settings: {},
      },
    });
    expect(compiled.memfsRevision).toBe(revision);
    expect(compiled.coreMemory).toContain("Original index");
    expect(compiled.coreMemory).not.toContain("Replacement index");
  } finally {
    advance.mockRestore();
    repo.cleanup();
  }
});

test("a timed-out memfs probe reuses a matching compilation and retries on the next turn", async () => {
  const repo = createTempGitRepo();
  const storageDir = await mkdtemp(join(tmpdir(), "prompt-timeout-"));
  const executor = new DeterministicPongExecutor();
  const dispatch = spyOn(executor, "execute");
  const backend = new LocalBackend({
    storageDir,
    memoryDir: repo.dir,
    memfsEnabled: true,
    executor,
  });
  const originalExec = processRunner.execBounded;
  const probe = spyOn(processRunner, "execBounded");
  try {
    const file = join(repo.dir, "MEMORY.md");
    await writeFile(file, "# Original memory");
    repo.git("add", ".");
    repo.git("commit", "-qm", "original");
    const agent = await backend.createAgent({
      name: "Timeout",
      system: "Instructions\n{CORE_MEMORY}",
    });
    const turn = async () => {
      const stream = await backend.createConversationMessageStream("default", {
        agent_id: agent.id,
        messages: [{ role: "user", content: "ping" }],
      });
      for await (const _ of stream) {
      }
    };
    await turn();
    const original = dispatch.mock.calls.at(-1)?.[0].systemPrompt;
    expect(original).toContain("Original memory");

    await writeFile(file, "# Updated memory");
    for (let i = 0; i < 8; i++)
      await writeFile(
        join(repo.dir, `note-${i}.md`),
        `---\nname: note-${i}\ndescription: Test note\n---\nnote`,
      );
    repo.git("add", ".");
    repo.git("commit", "-qm", "update");
    const timeout = Object.assign(new Error("Git timed out"), {
      code: "ETIMEDOUT",
    });
    for (const error of [
      timeout,
      new DOMException("Git timed out", "TimeoutError"),
    ]) {
      probe.mockRejectedValueOnce(error);
      await turn();
      expect(dispatch.mock.calls.at(-1)?.[0].systemPrompt).toBe(original);
      expect(
        dispatch.mock.calls.at(-1)?.[0].midConversationSystemPrompt,
      ).toBeUndefined();
    }
    let reads = 0;
    jest.useFakeTimers();
    probe.mockImplementation(async (command, args, options) => {
      if (options.signal) {
        expect(options.timeoutMs).toBe(5_000);
        reads++;
        jest.advanceTimersByTime(4_000);
      }
      return originalExec(command, args, options);
    });
    try {
      await turn();
      expect(reads).toBe(8);
      expect(dispatch.mock.calls.at(-1)?.[0].systemPrompt).toBe(original);
      expect(
        dispatch.mock.calls.at(-1)?.[0].midConversationSystemPrompt,
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
      probe.mockImplementation(originalExec);
    }
    await turn();
    expect(
      dispatch.mock.calls.at(-1)?.[0].midConversationSystemPrompt,
    ).toContain("Updated memory");

    probe.mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"));
    await expect(turn()).rejects.toThrow("Cancelled");
    const corrupt = Object.assign(new Error("corrupt Git object"), {
      code: 128,
    });
    probe.mockRejectedValueOnce(corrupt);
    await expect(turn()).rejects.toThrow("corrupt Git object");
    await backend.updateAgent(agent.id, { system: "Changed instructions" });
    probe.mockRejectedValueOnce(timeout);
    await expect(turn()).rejects.toThrow("Git timed out");
  } finally {
    probe.mockRestore();
    dispatch.mockRestore();
    repo.cleanup();
    await rm(storageDir, { recursive: true, force: true });
  }
});

test("read-only conversations compile committed memory without repairing hooks or Git config", async () => {
  const repo = createTempGitRepo();
  const storageDir = await mkdtemp(join(tmpdir(), "readonly-prompt-"));
  const previous = process.env[SANDBOX_READONLY_MEMORY_ENV];
  try {
    const file = join(repo.dir, "MEMORY.md");
    await writeFile(file, "# Committed index");
    repo.git("add", ".");
    repo.git("commit", "-qm", "original");
    const backend = new LocalBackend({
      storageDir,
      memoryDir: repo.dir,
      memfsEnabled: true,
    });
    const agent = await backend.createAgent({
      name: "Reader",
      system: "Instructions\n{CORE_MEMORY}",
    });
    const hook = join(repo.dir, ".git", "hooks", "pre-commit");
    const validator = join(
      repo.dir,
      ".git",
      "hooks",
      "letta-memory-constraints.cjs",
    );
    await rm(hook);
    await writeFile(validator, "stale");
    await writeFile(file, "# Uncommitted edit");
    repo.git("config", "user.name", "Original author");
    process.env[SANDBOX_READONLY_MEMORY_ENV] = "1";
    const conversation = await backend.createConversation({
      agent_id: agent.id,
    });
    const prompt = await backend.recompileConversation(conversation.id, {
      agent_id: agent.id,
    });
    expect(prompt).toContain("Committed index");
    expect(prompt).not.toContain("Uncommitted edit");
    expect(await readFile(validator, "utf8")).toBe("stale");
    await expect(readFile(hook)).rejects.toMatchObject({ code: "ENOENT" });
    expect(repo.git("config", "user.name")).toBe("Original author");
    delete process.env[SANDBOX_READONLY_MEMORY_ENV];
    await backend.recompileConversation(conversation.id, {
      agent_id: agent.id,
    });
    expect(await readFile(validator, "utf8")).not.toBe("stale");
    expect(repo.git("config", "user.name")).toBe("Reader");
  } finally {
    if (previous === undefined) delete process.env[SANDBOX_READONLY_MEMORY_ENV];
    else process.env[SANDBOX_READONLY_MEMORY_ENV] = previous;
    repo.cleanup();
    await rm(storageDir, { recursive: true, force: true });
  }
});

test("omits memory_metadata when memfs is disabled", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "prompt-no-memfs-"));
  const executor = new DeterministicPongExecutor();
  const dispatch = spyOn(executor, "execute");
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: true,
    executor,
  });
  const originalConfigDir = process.env.LETTA_CONFIG_DIR;
  try {
    await settingsManager.reset();
    process.env.LETTA_CONFIG_DIR = join(storageDir, "config");
    await settingsManager.initialize();
    const bareSystem =
      "You are a subagent inside a deterministic workflow. Return raw data.";
    const agent = await backend.createAgent({
      name: "StatelessWorker",
      system: bareSystem,
      tags: [MEMFS_DISABLED_TAG],
    });
    const stream = await backend.createConversationMessageStream("default", {
      agent_id: agent.id,
      messages: [{ role: "user", content: "ping" }],
    });
    for await (const _ of stream) {
    }
    const dispatchedPrompt = dispatch.mock.calls.at(-1)?.[0].systemPrompt;
    expect(dispatchedPrompt).toBe(bareSystem);

    const withPlaceholder = await compileLocalSystemPrompt({
      conversationId: "default",
      includeMemfs: false,
      agent: {
        id: agent.id,
        name: "StatelessWorker",
        system: "Start {CORE_MEMORY} end",
        tags: [MEMFS_DISABLED_TAG],
        model: "",
        model_settings: {},
      },
    });
    expect(withPlaceholder.coreMemory).toBe("");
    expect(withPlaceholder.content).toBe("Start  end");
  } finally {
    await settingsManager.reset();
    if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfigDir;
    dispatch.mockRestore();
    await rm(storageDir, { recursive: true, force: true });
  }
});
