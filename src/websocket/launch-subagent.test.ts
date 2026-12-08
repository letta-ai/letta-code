import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { Stream } from "@letta-ai/letta-client/streaming";
import WebSocket from "ws";
import { discoverClientSideSkills } from "@/agent/client-skills";
import { clearAllSubagents, getSnapshot } from "@/agent/subagent-state";
import {
  AppServerClient,
  type AppServerSocketConstructor,
} from "@/app-server-client";
import { __testSetBackend, type AgentCreateBody } from "@/backend";
import type {
  EnqueueReceipt,
  enqueueConversationMessage,
} from "@/backend/api/conversation-enqueue";
import {
  createAssistantMessageStream,
  type HeadlessTurnExecutor,
} from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local";
import { launchListenerConversation } from "@/headless-listener-launch";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import { collectForwardedSkills } from "@/tools/impl/forwarded-skills";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { send_agent_message } from "@/tools/impl/send-agent-message";
import { skill } from "@/tools/impl/skill";
import { consumeQueuedSkillContent } from "@/tools/impl/skill-content-registry";
import { handoff } from "@/tools/impl/subagent-tools";
import type { LaunchSubagentResponse } from "@/types/subagent-protocol";
import { type AppServerHandle, startAppServer } from "./app-server";

let home: string;
let server: AppServerHandle | undefined;
let client: AppServerClient | undefined;
const savedEnv = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const task of backgroundTasks.values()) task.abortController?.abort();
  await Promise.all(
    [...backgroundTasks.values()].map((task) => task.completion),
  );
  client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  backgroundTasks.clear();
  clearAllSubagents();
  __testSetBackend(null);
  await settingsManager.reset();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  if (home) await removeTestDir(home);
});

async function setupWorkerEnvironment() {
  home = await mkdtemp(join(tmpdir(), "launch-subagent-"));
  setEnv("HOME", home);
  setEnv("LETTA_CONFIG_DIR", join(home, "config"));
  setEnv("LETTA_API_KEY", undefined);
  setEnv("LETTA_EXTERNAL_AGENT_HARNESS_ONLY", undefined);
  setEnv("LETTA_FORBID_LOCAL_SUBAGENTS", undefined);
  setEnv("LETTA_SCRATCHPAD", home);
  setEnv("LETTA_DISABLE_MODS", "1");
  setEnv("LETTA_DISABLE_CRON_SCHEDULER", "1");
  setEnv("LETTA_LOCAL_BACKEND_DIR", join(home, "store"));
  setEnv("LETTA_LOCAL_BACKEND_EXECUTOR", "deterministic");
  setEnv(
    "LETTA_CODE_BIN",
    process.env.LETTA_TEST_SUBAGENT_BIN ?? process.execPath,
  );
  setEnv(
    "LETTA_CODE_BIN_ARGS_JSON",
    process.env.LETTA_TEST_SUBAGENT_ARGS_JSON ??
      JSON.stringify([
        "--loader=.md:text",
        "--loader=.mdx:text",
        "--loader=.txt:text",
        resolve(import.meta.dir, "../index.ts"),
      ]),
  );
  await settingsManager.reset();
  await settingsManager.initialize();
}

test("external tool launches a prepared child through the real App Server and child CLI", async () => {
  await setupWorkerEnvironment();
  let issuedDispatch = false;
  const backend = new LocalBackend({
    storageDir: join(home, "store"),
    memfsEnabled: false,
    executor: {
      async execute() {
        if (issuedDispatch) return createAssistantMessageStream();
        issuedDispatch = true;
        return {
          controller: new AbortController(),
          async *[Symbol.asyncIterator]() {
            yield {
              message_type: "approval_request_message",
              tool_call: {
                tool_call_id: "dispatch-1",
                name: "dispatch_child",
                arguments: "{}",
              },
            };
            yield {
              message_type: "stop_reason",
              stop_reason: "requires_approval",
            };
          },
        } as unknown as Stream<LettaStreamingResponse>;
      },
    },
  });
  __testSetBackend(backend);
  const parent = await backend.createAgent({
    name: "Parent",
    model: "anthropic/claude-sonnet-4-6",
    system: "PARENT_PROMPT",
  } as AgentCreateBody);
  const worker = await backend.createAgent({
    name: "Worker",
    model: "anthropic/claude-sonnet-4-6",
    system: "WORKER_PROMPT",
  } as AgentCreateBody);
  settingsManager.setMemfsEnabled(parent.id, false);
  settingsManager.setMemfsEnabled(worker.id, false);
  await settingsManager.flush();
  const parentConv = await backend.createConversation({ agent_id: parent.id });
  const child = await backend.createConversation({ agent_id: worker.id });
  const originalParent = await backend.retrieveAgent(parent.id);
  const originalWorker = await backend.retrieveAgent(worker.id);
  server = await startAppServer({ listen: "ws://127.0.0.1:0" });
  client = await new AppServerClient({
    url: server.controlUrl,
    WebSocket: WebSocket as unknown as AppServerSocketConstructor,
    requestTimeoutMs: 15_000,
  }).connect();
  const connectedClient = client;
  expect((await client.info()).capabilities.launch_subagent).toBe(true);
  const runtime = { agent_id: parent.id, conversation_id: parentConv.id };
  expect(
    (
      await client.runtimeStart({
        ...runtime,
        cwd: home,
        recover_approvals: false,
        external_tools: [
          {
            tools: [
              {
                name: "dispatch_child",
                description: "Launch the prepared child",
                parameters: { type: "object", properties: {} },
              },
            ],
          },
        ],
      })
    ).success,
  ).toBe(true);
  const dispatched = Promise.withResolvers<LaunchSubagentResponse>();
  client.onExternalToolCall(async (call) => {
    try {
      const result = await connectedClient.launchSubagent({
        runtime,
        tool_call_id: call.tool_call_id,
        args: {
          subagent_type: "custom",
          conversation_id: child.id,
          prompt: "Reply from the prepared worker",
          description: "Prepared worker",
        },
      });
      dispatched.resolve(result);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      dispatched.reject(error);
      throw error;
    }
  });
  client.input({
    runtime,
    payload: {
      kind: "create_message",
      messages: [{ role: "user", content: "Dispatch the worker" }],
    },
  });
  const result = await dispatched.promise;
  expect(result.success).toBe(true);
  if (!result.success) throw new Error(result.error);
  expect(result.conversation_id).toBe(child.id);
  expect(result.agent_id).toBe(worker.id);
  const task = backgroundTasks.get(result.task_id);
  expect(task?.runtimeScope).toEqual({
    agentId: parent.id,
    conversationId: parentConv.id,
  });
  expect(
    getSnapshot().agents.find((a) => a.conversationId === child.id)?.toolCallId,
  ).toBe("dispatch-1");
  await task?.completion;
  for (let i = 0; task?.status === "running" && i < 500; i++)
    await Bun.sleep(10);
  expect(task?.status, task?.error).toBe("completed");
  expect(readFileSync(task?.outputFile as string, "utf8")).toContain("pong");
  expect((await backend.retrieveAgent(parent.id)).system).toBe(
    originalParent.system,
  );
  expect((await backend.retrieveAgent(worker.id)).system).toBe(
    originalWorker.system,
  );
  const failure = await client.launchSubagent({
    runtime,
    args: {
      subagent_type: "custom",
      conversation_id: parentConv.id,
      prompt: "bad",
      description: "bad",
    },
  });
  expect(failure).toMatchObject({
    success: false,
    error: "A subagent cannot run in its parent conversation",
  });
}, 60_000);

const selectedGuide =
  "---\nname: selected-guide\ndescription: Forwarded worker guide\n---\nRead reference.txt.";
const nestedGuide =
  "---\ndescription: Nested worker guide\n---\nUse the nested guide.";

async function writeSkill(root: string, name: string, content: string) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), content);
}

async function prepareSkillLaunch(executor?: HeadlessTurnExecutor) {
  await setupWorkerEnvironment();
  const backend = new LocalBackend({
    storageDir: join(home, "store"),
    memfsEnabled: false,
    executor,
  });
  __testSetBackend(backend);
  const parent = await backend.createAgent({
    name: "Parent",
    model: "anthropic/claude-sonnet-4-6",
    system: "Parent",
  } as AgentCreateBody);
  settingsManager.setMemfsEnabled(parent.id, false);
  await settingsManager.flush();
  const conversation = await backend.createConversation({
    agent_id: parent.id,
  });
  const source = join(home, "parent-only-skills");
  await writeSkill(source, "selected-guide", selectedGuide);
  await writeSkill(
    source,
    "unselected-guide",
    "---\nname: unselected-guide\n---\nUnused.",
  );
  await writeSkill(source, "section/nested-guide", nestedGuide);
  await writeFile(
    join(source, "selected-guide", "reference.txt"),
    "Guide reference",
  );
  return {
    backend,
    source,
    parentScope: { agentId: parent.id, conversationId: conversation.id },
    parentContext: {
      agentId: parent.id,
      conversationId: conversation.id,
      workingDirectory: home,
      skillsDirectory: source,
    },
  };
}

test("a local Letta Handoff initializes the spawned worker with selected parent skills", async () => {
  const { parentContext, source } = await prepareSkillLaunch();
  const receipt = await runWithRuntimeContext(parentContext, () =>
    handoff({
      harness: "letta",
      computer: "local",
      title: "Use the selected guides",
      task: "Review these guides.",
      fork_context: false,
      skills: ["selected-guide", "section/nested-guide"],
    }),
  );
  expect(receipt.status, receipt.content).toBe("success");
  const taskId = receipt.content.match(/task ID: (\S+)/)?.[1];
  const conversationId = receipt.content.match(/Conversation ID: (\S+)/)?.[1];
  const agentId = receipt.content.match(/Agent ID: (\S+)/)?.[1];
  if (!taskId || !conversationId || !agentId) throw new Error(receipt.content);
  await rm(source, { recursive: true });
  const task = backgroundTasks.get(taskId);
  await task?.completion;
  expect(task?.status, task?.error).toBe("completed");
  const { skills } = await discoverClientSideSkills({
    agentId,
    conversationId,
    workingDirectory: home,
    skillSources: [],
  });
  expect(skills.map((entry) => entry.id)).toEqual([
    "section/nested-guide",
    "selected-guide",
  ]);
  const workerScope = { agentId, conversationId };
  await runWithRuntimeContext(workerScope, () =>
    skill({ skill: "selected-guide", toolCallId: "local-skill" }),
  );
  const [{ content } = { content: "" }] =
    consumeQueuedSkillContent(workerScope);
  expect(content).toContain("Read reference.txt.");
  expect(content).toContain("<file>reference.txt</file>");
}, 60_000);

test("a remote Letta launch stages skills through runtime_start and a follow-up can invoke them", async () => {
  const prompts: string[] = [];
  const { backend, parentContext, parentScope, source } =
    await prepareSkillLaunch({
      async execute({ systemPrompt }) {
        prompts.push(systemPrompt ?? "");
        return createAssistantMessageStream();
      },
    });
  const worker = await backend.createAgent({
    name: "Worker",
    model: "anthropic/claude-sonnet-4-6",
    system: "Worker",
  } as AgentCreateBody);
  const child = await backend.createConversation({ agent_id: worker.id });
  const scope = { agent_id: worker.id, conversation_id: child.id };
  const workerScope = { agentId: worker.id, conversationId: child.id };
  const cwd = join(home, "worker-project");
  const forwardedSkills = await runWithRuntimeContext(parentContext, () =>
    collectForwardedSkills(
      ["selected-guide", "section/nested-guide"],
      parentScope.agentId,
      true,
    ),
  );
  await rm(source, { recursive: true });
  await writeSkill(
    join(cwd, ".agents", "skills"),
    "selected-guide",
    "---\nname: selected-guide\ndescription: Different local guide\n---\nThe local copy.",
  );
  server = await startAppServer({ listen: "ws://127.0.0.1:0" });
  const connect = () =>
    new AppServerClient({
      url: server?.controlUrl as string,
      WebSocket: WebSocket as unknown as AppServerSocketConstructor,
    }).connect();
  client = await connect();
  const observer = client;
  await observer.runtimeStart({ ...scope, cwd, recover_approvals: false });
  const enqueue: typeof enqueueConversationMessage = async (input) => {
    observer.input({
      runtime: scope,
      payload: {
        kind: "create_message",
        messages: [
          {
            role: "user",
            content: input.content,
            client_message_id: input.clientMessageId,
          },
        ],
      },
    });
    return {
      ...scope,
      client_message_id: input.clientMessageId,
      workflow_id: "test-workflow",
      super_run_id: "test-run",
      status: "queued",
    } satisfies EnqueueReceipt;
  };
  function waitForTurn() {
    const finished = Promise.withResolvers<void>();
    const detach = observer.onMessage((message) => {
      if (
        message.type !== "turn_finished" ||
        message.runtime?.conversation_id !== child.id
      )
        return;
      detach();
      finished.resolve();
    });
    return finished.promise;
  }
  const firstTurn = waitForTurn();
  const connection = await connect();
  expect(
    await launchListenerConversation(
      {
        backend,
        connectionId: "conn-worker",
        scope,
        cwd,
        mode: "unrestricted",
        content: "Initial assignment",
        settings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
          agent_role: "subagent",
        },
        forwardedSkills,
        noWait: true,
      },
      { client: connection, enqueue },
    ),
  ).toMatchObject({ status: "queued" });
  await firstTurn;

  const nextTurn = waitForTurn();
  const next = await runWithRuntimeContext(parentContext, () =>
    send_agent_message(
      { conversation_id: child.id, message: "Follow-up assignment" },
      {
        backend: {
          capabilities: { ...backend.capabilities, environmentRouting: true },
          createConversation: backend.createConversation.bind(backend),
          retrieveAgent: backend.retrieveAgent.bind(backend),
          retrieveConversation: backend.retrieveConversation.bind(backend),
        },
        enqueue,
      },
    ),
  );
  expect(next.status, next.content).toBe("success");
  await nextTurn;
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("Forwarded worker guide");
    expect(prompt).toContain("Nested worker guide");
    expect(prompt).not.toContain("Different local guide");
    expect(prompt).not.toContain("unselected-guide");
    expect(prompt.match(/`selected-guide`/g)).toHaveLength(1);
  }
  const { skills } = await discoverClientSideSkills({
    ...workerScope,
    workingDirectory: cwd,
  });
  const selected = skills.find(({ id }) => id === "selected-guide");
  expect(await readFile(selected?.path as string, "utf8")).toBe(selectedGuide);
  await runWithRuntimeContext({ ...workerScope, workingDirectory: cwd }, () =>
    skill({ skill: "selected-guide", toolCallId: "remote-skill" }),
  );
  expect(consumeQueuedSkillContent(workerScope)[0]?.content).toContain(
    "Read reference.txt.",
  );
  expect(
    (
      await discoverClientSideSkills({
        ...parentScope,
        workingDirectory: cwd,
        skillSources: [],
      })
    ).skills,
  ).toEqual([]);
}, 30_000);
