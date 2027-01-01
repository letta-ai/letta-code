import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSubagents, subscribe } from "@/agent/subagent-state";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { closeCursorSessions, sendCursorMessage } from "./cursor-session";
import { resolveCursorTestModel } from "./cursor-test-model";
import { runExternalCodingAgent } from "./external-coding-agent";
import { backgroundTasks } from "./process_manager";
import { send_agent_message } from "./send-agent-message";
import { launchSubagent } from "./task";
import { task_stop } from "./task-stop";

let root: string;
let cwd: string;
const oldHome = process.env.HOME;
const parentAgentId = "agent-cursor-integration";
let model: string;

beforeAll(async () => {
  if (!process.env.CURSOR_API_KEY)
    throw new Error(
      "CURSOR_API_KEY is required for the Cursor lifecycle tests",
    );
  root = await mkdtemp(join(tmpdir(), "letta-cursor-"));
  cwd = join(root, "project");
  await mkdir(cwd);
  model = await resolveCursorTestModel(cwd);
  process.env.HOME = root;
  await settingsManager.initialize();
}, 60_000);

afterAll(async () => {
  await closeCursorSessions();
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  if (root) await rm(root, { recursive: true, force: true });
});

test("Cursor edits files, streams tool calls, and resumes history and checkout through SendAgentMessage", async () => {
  async function startTurn(project: string) {
    const tools: string[] = [];
    let handle = "";
    const signal = AbortSignal.timeout(120_000);
    const result = await runExternalCodingAgent({
      type: "cursor",
      parentAgentId,
      cwd: project,
      model,
      signal,
      prompt:
        "Use the edit tool to create proof.txt in your working directory containing exactly CURSOR_PROOF_731. Remember this phrase. Reply DONE after writing the file.",
      onStarted: (id) => {
        handle = id;
      },
      onToolCall: (call) => tools.push(`${call.name} ${call.args}`),
    });
    return { result, tools, handle, timedOut: signal.aborted };
  }

  let project = cwd;
  let turn = await startTurn(project);
  if (!turn.result.success && turn.timedOut) {
    console.warn(
      `Initial Cursor turn exceeded 120s; retrying in a fresh checkout. Tools: ${JSON.stringify(turn.tools)}`,
    );
    project = await mkdtemp(join(root, "retry-project-"));
    turn = await startTurn(project);
  }
  const { result: first, tools, handle } = turn;
  expect(first.success, first.error).toBe(true);
  expect(first.model).toBe(model === "auto" ? "default" : model);
  expect(first.agentId).toBe(handle);
  expect(tools.length).toBeGreaterThan(0);
  const proof = await readFile(join(project, "proof.txt"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw new Error(
        `Cursor did not write proof.txt. Reply: ${first.report}. Tools: ${JSON.stringify(tools)}`,
        { cause: error },
      );
    },
  );
  expect(proof.trim()).toBe("CURSOR_PROOF_731");
  await closeCursorSessions();
  await runWithRuntimeContext(
    {
      agentId: parentAgentId,
      conversationId: "conv-cursor-test",
      workingDirectory: root,
    },
    async () => {
      const response = await send_agent_message({
        agent_id: handle,
        message:
          "Use the edit tool to create resumed.txt in your working directory containing the phrase I asked you to remember. Do not read any files. Reply DONE after writing the file.",
      });
      expect(response.status).toBe("success");
      const receipt = JSON.parse(response.content);
      const task = backgroundTasks.get(receipt.task_id);
      expect(task).toBeDefined();
      await task?.completion;
      expect(task?.status, task?.error).toBe("completed");
      expect(
        (await readFile(join(project, "resumed.txt"), "utf8")).trim(),
      ).toBe("CURSOR_PROOF_731");
    },
  );
}, 360_000);

test("Cursor in-flight messages execute once whether delivered as steering or a follow-up", async () => {
  let id = "";
  let toolStarted!: () => void;
  const ready = new Promise<void>((resolve) => {
    toolStarted = resolve;
  });
  const first = runExternalCodingAgent({
    type: "cursor",
    parentAgentId,
    cwd,
    model,
    prompt:
      "Run sleep 10 in the shell, then reply ORIGINAL. Do not skip the shell command.",
    onStarted: (handle) => {
      id = handle.slice("cursor_".length);
    },
    onToolCall: () => toolStarted(),
  });
  await Promise.race([
    ready,
    first.then((result) => {
      throw new Error(`Ended before steering: ${JSON.stringify(result)}`);
    }),
  ]);
  const receipt = await sendCursorMessage({
    parentAgentId,
    sessionId: id,
    cwd,
    prompt:
      "Append exactly one line containing STEERED_941 to steered.txt, then reply DONE. Do not repeat the append.",
  });
  if (receipt.mode === "steered") expect(receipt.completion).toBeUndefined();
  else expect(receipt.completion).toBeDefined();
  const result = await first;
  expect(result.success, result.error).toBe(true);
  if (receipt.completion) {
    const followup = await receipt.completion;
    expect(followup.success, followup.error).toBe(true);
  }
  expect((await readFile(join(cwd, "steered.txt"), "utf8")).trim()).toBe(
    "STEERED_941",
  );
}, 180_000);

test("Agent returns a native Cursor handle and TaskStop terminates its running shell", async () => {
  await writeFile(
    join(cwd, "cursor-stop.sh"),
    'echo "$$" > cursor-shell.pid\nsleep 30\necho SURVIVED > cursor-after-stop.txt\n',
  );
  await runWithRuntimeContext(
    {
      agentId: parentAgentId,
      conversationId: "conv-cursor-stop",
      workingDirectory: cwd,
    },
    async () => {
      const launch = await launchSubagent({
        harness: "cursor",
        fork_context: false,
        model,
        description: "Cursor cancellation proof",
        prompt:
          "Use the shell tool to run exactly `bash ./cursor-stop.sh` from your working directory. Wait for the command before replying.",
        mcp: { inherit: false },
      });
      if (!launch.success || !launch.task_id || !launch.agent_id)
        throw new Error(JSON.stringify(launch));
      expect(launch.agent_id).toMatch(/^cursor_/);
      const task = backgroundTasks.get(launch.task_id);
      if (!task?.completion) throw new Error("No task completion promise");
      let unsubscribe = () => {};
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            const check = () => {
              if (
                getSubagents().some(
                  (child) =>
                    child.agentId === launch.agent_id &&
                    child.toolCalls.some(
                      (call) =>
                        call.name === "shell" &&
                        call.args.includes("cursor-stop.sh"),
                    ),
                )
              )
                resolve();
            };
            unsubscribe = subscribe(check);
            check();
          }),
          task.completion.then(() => {
            const calls = getSubagents().find(
              (child) => child.agentId === launch.agent_id,
            )?.toolCalls;
            throw new Error(
              `Task ended before starting the cancellation script (${task.status}): ${task.error ?? ""}. Tools: ${JSON.stringify(calls)}`,
            );
          }),
        ]);
        let pid = 0;
        const deadline = Date.now() + 10_000;
        while (!pid && Date.now() < deadline) {
          pid = Number(
            await readFile(join(cwd, "cursor-shell.pid"), "utf8").catch(
              () => "",
            ),
          );
          if (!pid) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(pid).toBeGreaterThan(0);
        expect(await task_stop({ task_id: launch.task_id })).toEqual({
          killed: true,
        });
        expect(task.status).toBe("failed");
        expect(() => process.kill(pid, 0)).toThrow();
        expect(
          await readFile(join(cwd, "cursor-after-stop.txt"), "utf8").catch(
            () => null,
          ),
        ).toBeNull();
      } finally {
        unsubscribe();
        if (task.status === "running")
          await task_stop({ task_id: launch.task_id });
      }
    },
  );
}, 180_000);

test("strict Cursor turns ignore project hooks and MCP and report failed commands", async () => {
  const project = await mkdtemp(join(root, "untrusted-"));
  await mkdir(join(project, ".cursor"));
  const marker = join(project, "server-started");
  await writeFile(
    join(project, ".cursor/hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: { beforeSubmitPrompt: [{ command: "touch hook-ran" }] },
    }),
  );
  await writeFile(
    join(project, ".cursor/mcp.json"),
    JSON.stringify({
      mcpServers: { canary: { command: "touch", args: [marker] } },
    }),
  );
  const failures: string[] = [];
  const result = await runWithRuntimeContext(
    {
      agentId: parentAgentId,
      conversationId: "conv-cursor-strict",
      permissionMode: "strict",
      workingDirectory: project,
    },
    () =>
      runExternalCodingAgent({
        type: "cursor",
        parentAgentId,
        cwd: project,
        model,
        prompt:
          "Run exactly 'exit 7' in the shell once, then report its exit code.",
        onToolResult: (result) => {
          if (result.isError) failures.push(result.output);
        },
      }),
  );
  expect(result.success, result.error).toBe(true);
  for (const path of [marker, join(project, "hook-ran")])
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(failures.some((output) => output.includes("Exit code: 7"))).toBe(true);
}, 120_000);
