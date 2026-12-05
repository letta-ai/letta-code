import { expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeterministicPongExecutor } from "@/backend/dev/headless-turn-executor";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import * as processRunner from "@/utils/bounded-process";
import { LocalBackend } from "./local-backend";
import { compileLocalSystemPrompt } from "./system-prompt-compilation";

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

test("a Git timeout rejects prompt compilation instead of returning partial memory", async () => {
  const repo = createTempGitRepo();
  const timedOut = Object.assign(new Error("Git timed out"), {
    code: "ETIMEDOUT",
  });
  const run = processRunner.execBounded;
  const git = spyOn(processRunner, "execBounded").mockImplementation(
    (command, args, options) =>
      options.cwd === repo.dir && args.includes("show")
        ? Promise.reject(timedOut)
        : run(command, args, options),
  );
  try {
    await writeFile(join(repo.dir, "MEMORY.md"), "# Index\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "index");
    await expect(
      compileLocalSystemPrompt({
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
      }),
    ).rejects.toBe(timedOut);
  } finally {
    git.mockRestore();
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
