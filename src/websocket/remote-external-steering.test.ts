import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { clearAllSubagents } from "@/agent/subagent-state";
import {
  AppServerClient,
  type AppServerSocketConstructor,
} from "@/app-server-client";
import { LETTA_CLOUD_API_URL } from "@/auth/oauth";
import { __testSetBackend, type AgentCreateBody } from "@/backend";
import type { SubagentSpawn } from "@/backend/api/subagents";
import { createAssistantMessageStream } from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import { collectForwardedSkills } from "@/tools/impl/forwarded-skills";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { launchRemoteExternalCodingAgent } from "@/tools/impl/remote-external-coding-agent";
import { spawnBackgroundSubagentTask } from "@/tools/impl/task";
import type { SubagentSnapshot } from "@/types/protocol_v2";
import { type AppServerHandle, startAppServer } from "./app-server";

let home: string;
let server: AppServerHandle | undefined;
let client: AppServerClient | undefined;
const extraClients = new Set<AppServerClient>();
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
  for (const connection of extraClients) connection.close();
  extraClients.clear();
  client?.close();
  await server?.close();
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

async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
  description: string,
): Promise<T> {
  for (let i = 0; i < 500; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function parseWorkerLog(text: string) {
  return text
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          event: string;
          resume?: string;
          prompt?: string;
          image?: string;
          skills?: string[];
        },
    );
}

test("reads complete worker log records while the next append is in progress", () => {
  const started = { event: "started" };
  const partial = `${JSON.stringify(started)}\n{"event":"prompt","prompt":"work`;
  expect(parseWorkerLog(partial)).toEqual([started]);
  expect(parseWorkerLog(`${partial}"}\n`)).toEqual([
    started,
    { event: "prompt", prompt: "work" },
  ]);
});

const fakeClaude = String.raw`#!/usr/bin/env bun
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = (value) => appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(value) + "\n");
if (process.argv.includes("auth")) {
  process.stdout.write(JSON.stringify({ loggedIn: true }) + "\n");
  process.exit(0);
}
const resumeIndex = process.argv.indexOf("--resume");
const skillIndex = process.argv.indexOf("--add-dir");
const roots = skillIndex < 0 ? [] : process.argv.slice(skillIndex + 1);
const skills = roots.flatMap((root) => {
  const dir = join(root, ".claude", "skills");
  return readdirSync(dir).map((name) => readFileSync(join(dir, name, "SKILL.md"), "utf8"));
});
log({ event: "started", resume: resumeIndex >= 0 ? process.argv[resumeIndex + 1] : null, skills });
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
output({ type: "system", subtype: "init", session_id: resumeIndex >= 0 ? process.argv[resumeIndex + 1] : null });
const start = () => {
  output({ type: "stream_event", event: { type: "message_start" } });
  output({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
};
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const value = JSON.parse(line);
  if (value.type === "control_request") {
    log({ event: "interrupt", requestId: value.request_id });
    output({ type: "control_response", response: { subtype: "success", request_id: value.request_id } });
    output({ type: "result", is_error: false, result: "interrupted result" });
    return;
  }
  const content = value.message?.content ?? [];
  const prompt = content[0]?.text;
  const image = content.find((part) => part.type === "image")?.source.data;
  log({ event: "prompt", prompt, image });
  if (prompt === "steer the active run" || prompt === "finish resumed run") {
    setTimeout(() => {
      start();
      output({
        type: "result",
        is_error: false,
        result: prompt === "steer the active run" ? "steered result" : "resumed result",
      });
    }, 25);
    return;
  }
  start();
});
`;

test.skipIf(process.platform === "win32")(
  "persists a remote launch's cloud options from the executing worker",
  async () => {
    home = await mkdtemp(join(tmpdir(), "remote-worker-persistence-"));
    const binDir = join(home, "bin");
    const fakePath = join(binDir, "claude");
    await Bun.write(fakePath, fakeClaude);
    await chmod(fakePath, 0o755);
    setEnv("LETTA_CONFIG_DIR", join(home, "config"));
    setEnv("LETTA_SCRATCHPAD", home);
    setEnv("LETTA_DISABLE_MODS", "1");
    setEnv("LETTA_DISABLE_CRON_SCHEDULER", "1");
    setEnv("LETTA_LOCAL_BACKEND_EXPERIMENTAL", "0");
    setEnv("LETTA_BASE_URL", LETTA_CLOUD_API_URL);
    setEnv("LETTA_API_KEY", "test-api-key");
    setEnv("FAKE_CLAUDE_LOG", join(home, "fake-claude.jsonl"));
    setEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    await settingsManager.reset();
    await settingsManager.initialize();
    const backend = new LocalBackend({
      storageDir: join(home, "store"),
      memfsEnabled: false,
      executor: { execute: async () => createAssistantMessageStream() },
    });
    __testSetBackend(backend);
    const parent = await backend.createAgent({
      name: "Parent",
      model: "anthropic/claude-sonnet-4-6",
      system: "PARENT_PROMPT",
    } as AgentCreateBody);
    settingsManager.setMemfsEnabled(parent.id, false);
    const conversation = await backend.createConversation({
      agent_id: parent.id,
    });
    const created = Promise.withResolvers<SubagentSpawn>();
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          url: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          const path = new URL(String(url)).pathname;
          if (path === "/v1/subagents" && init?.method === "POST") {
            created.resolve(JSON.parse(String(init.body)));
            return Response.json({ subagent_id: "persisted-worker" });
          }
          if (
            path === "/v1/subagents/persisted-worker" &&
            init?.method === "PATCH"
          )
            return Response.json({});
          return Response.json({}, { status: 404 });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      server = await startAppServer({ listen: "ws://127.0.0.1:0" });
      client = await new AppServerClient({
        url: server.controlUrl,
        WebSocket: WebSocket as unknown as AppServerSocketConstructor,
      }).connect();
      const runtime = { agent_id: parent.id, conversation_id: conversation.id };
      expect(
        (
          await client.runtimeStart({
            ...runtime,
            cwd: home,
            recover_approvals: false,
          })
        ).success,
      ).toBe(true);

      const serverUrl = server.controlUrl;
      const commit = "a".repeat(40);
      const launched = await launchRemoteExternalCodingAgent(
        {
          type: "claude-code",
          computer: "cloud",
          prompt: "Inspect the workspace",
          description: "Remote worker with cloud options",
          parentScope: { agentId: parent.id, conversationId: conversation.id },
          cloudOptions: {
            githubRepositories: [
              { owner: "example", repo: "pinned", commit },
              { owner: "example", repo: "unpinned" },
            ],
            sandboxSize: "large",
          },
        },
        {
          spawn: spawnBackgroundSubagentTask,
          requestWorkerPersistence: true,
          resolveComputer: async () => ({
            connectionId: "local-test",
            environment: {
              id: "environment-e2e",
              connectionId: "local-test",
              deviceId: "device-e2e",
              connectionName: "cloud",
              organizationId: "organization-e2e",
              podId: null,
              connectedAt: null,
              lastHeartbeat: null,
              lastSeenAt: Date.now(),
              firstSeenAt: Date.now(),
              metadata: {
                launch_subagent_notify_caller: true,
                external_fork_context: true,
                worker_persists_status: true,
              },
            },
          }),
          connect: async () => {
            const connected = await new AppServerClient({
              url: serverUrl,
              WebSocket: WebSocket as unknown as AppServerSocketConstructor,
            }).connect();
            extraClients.add(connected);
            return connected;
          },
        },
      );
      if (!launched.success) throw new Error(launched.error);
      expect(await created.promise).toMatchObject({
        parent_conversation_id: conversation.id,
        repositories: [`example/pinned@${commit}`, "example/unpinned"],
        sandbox_size: "large",
      });
    } finally {
      const tasks = [...backgroundTasks.values()];
      for (const task of tasks) task.abortController?.abort();
      await Promise.all(tasks.map((task) => task.completion));
      fetch.mockRestore();
    }
  },
  15_000,
);

test.skipIf(process.platform === "win32")(
  "steers, resumes, stops, and scopes a remote external agent over a real websocket",
  async () => {
    home = await mkdtemp(join(tmpdir(), "remote-external-steering-"));
    const binDir = join(home, "bin");
    const fakePath = join(binDir, "claude");
    const logPath = join(home, "fake-claude.jsonl");
    await Bun.write(fakePath, fakeClaude);
    await chmod(fakePath, 0o755);
    await writeFile(logPath, "");
    setEnv("HOME", home);
    const external = join(home, "external-skills");
    const automatic =
      "---\nname: automatic-guide\n---\nConfigured external skill.";
    setEnv("LETTA_EXTERNAL_SKILLS_DIRECTORY", external);
    await mkdir(join(external, "automatic-guide"), { recursive: true });
    await writeFile(join(external, "automatic-guide", "SKILL.md"), automatic);
    setEnv("LETTA_SCRATCHPAD", home);
    setEnv("LETTA_DISABLE_MODS", "1");
    setEnv("LETTA_DISABLE_CRON_SCHEDULER", "1");
    setEnv("LETTA_BASE_URL", "http://127.0.0.1:8283");
    setEnv("LETTA_API_KEY", undefined);
    setEnv("LETTA_LOCAL_BACKEND_DIR", join(home, "store"));
    setEnv("LETTA_LOCAL_BACKEND_EXECUTOR", "deterministic");
    setEnv("FAKE_CLAUDE_LOG", logPath);
    setEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    await settingsManager.reset();
    await settingsManager.initialize();
    const backend = new LocalBackend({
      storageDir: join(home, "store"),
      memfsEnabled: false,
      executor: {
        async execute() {
          return createAssistantMessageStream();
        },
      },
    });
    __testSetBackend(backend);
    const parent = await backend.createAgent({
      name: "Parent",
      model: "anthropic/claude-sonnet-4-6",
      system: "PARENT_PROMPT",
    } as AgentCreateBody);
    settingsManager.setMemfsEnabled(parent.id, false);
    await settingsManager.flush();
    const conversation = await backend.createConversation({
      agent_id: parent.id,
    });
    server = await startAppServer({ listen: "ws://127.0.0.1:0" });
    const connect = async () => {
      const connection = await new AppServerClient({
        url: server?.controlUrl as string,
        WebSocket: WebSocket as unknown as AppServerSocketConstructor,
        requestTimeoutMs: 15_000,
      }).connect();
      extraClients.add(connection);
      return connection;
    };
    client = await connect();
    extraClients.delete(client);
    const runtime = {
      agent_id: parent.id,
      conversation_id: conversation.id,
    };
    expect(
      (
        await client.runtimeStart({
          ...runtime,
          cwd: home,
          recover_approvals: false,
        })
      ).success,
    ).toBe(true);
    expect((await client.info()).capabilities.subagent_message).toBe(true);

    const snapshots: SubagentSnapshot[] = [];
    client.onMessage((message) => {
      if (
        message.type === "update_subagent_state" &&
        message.runtime?.agent_id === runtime.agent_id &&
        message.runtime.conversation_id === runtime.conversation_id
      ) {
        snapshots.push(...message.subagents);
      }
    });
    const parentScope = {
      agentId: runtime.agent_id,
      conversationId: runtime.conversation_id,
    };
    const history = Array.from({ length: 12 }, (_, index) => ({
      id: `parent-message-${index}`,
      message_type: "user_message",
      content: `Source-only history ${index} ${"界".repeat(3_900)}`,
    }));
    const listMessages = spyOn(
      backend,
      "listConversationMessages",
    ).mockResolvedValueOnce({
      getPaginatedItems: () => history,
    } as Awaited<ReturnType<typeof backend.listConversationMessages>>);
    const retrieveConversation = spyOn(
      backend,
      "retrieveConversation",
    ).mockRejectedValueOnce(new Error("No context IDs"));
    const parentConfig = join(home, "parent-config");
    const parentSkills = join(
      parentConfig,
      "agents",
      parent.id,
      "memory",
      "skills",
    );
    const selected =
      "---\nname: selected-guide\n---\nSelected skill from the parent.";
    for (const [name, body] of [
      ["selected-guide", selected],
      ["other-guide", "---\nname: other-guide\n---\nDifferent skill."],
    ] as const) {
      await mkdir(join(parentSkills, name), { recursive: true });
      await writeFile(join(parentSkills, name, "SKILL.md"), body);
    }
    const remoteConfig = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = parentConfig;
    const forwardedSkills = await runWithRuntimeContext(
      { agentId: parent.id, workingDirectory: home },
      () => collectForwardedSkills(["selected-guide"], parent.id),
    ).finally(() => {
      if (remoteConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = remoteConfig;
    });
    await rm(parentConfig, { recursive: true });
    const launched = await launchRemoteExternalCodingAgent(
      {
        type: "claude-code",
        computer: "cloud",
        prompt: "initial assignment",
        forkContext: true,
        description: "remote fake Claude",
        forwardedSkills,
        toolCallId: "launch-call",
        parentScope,
      },
      {
        spawn: spawnBackgroundSubagentTask,
        resolveComputer: async () => ({
          connectionId: "local-test",
          environment: {
            id: "environment-e2e",
            connectionId: "local-test",
            deviceId: "device-e2e",
            connectionName: "test computer",
            organizationId: "organization-e2e",
            podId: null,
            connectedAt: Date.now(),
            lastHeartbeat: Date.now(),
            lastSeenAt: Date.now(),
            firstSeenAt: Date.now(),
            metadata: {
              launch_subagent_notify_caller: true,
              external_fork_context: true,
              subagent_message: true,
            },
          },
        }),
        connect: async () => connect(),
      },
    );
    expect(launched.success).toBe(true);
    if (!launched.success) throw new Error(launched.error);
    expect(launched.agent_id).toMatch(/^claude_[0-9a-f-]{36}@device-e2e$/);
    const bareAgentId = launched.agent_id?.split("@")[0] as string;
    expect(
      await waitFor(
        () =>
          snapshots.find(
            (entry) =>
              entry.tool_call_id === "launch-call" &&
              entry.agent_id === bareAgentId,
          ),
        "launch snapshot agent ID",
      ),
    ).toBeDefined();

    const initialPrompt = await waitFor(async () => {
      const records = parseWorkerLog(await readFile(logPath, "utf8"));
      return records.find((entry) => entry.event === "prompt")?.prompt;
    }, "initial worker prompt");
    const firstLaunch = parseWorkerLog(await readFile(logPath, "utf8")).find(
      (entry) => entry.event === "started",
    );
    expect(firstLaunch?.skills).toEqual([selected, automatic]);
    expect(initialPrompt).toContain("initial assignment");
    expect(initialPrompt).toContain(history[0]?.content as string);
    expect(Buffer.byteLength(initialPrompt)).toBeGreaterThan(128 * 1024);
    expect(listMessages).toHaveBeenCalledTimes(1);
    listMessages.mockRestore();
    retrieveConversation.mockRestore();

    const steered = await client.sendSubagentMessage({
      runtime,
      agent_id: bareAgentId,
      message: "steer the active run",
      tool_call_id: "steer-call",
    });
    expect(steered).toMatchObject({ success: true, delivery: "steered" });
    await waitFor(
      () =>
        snapshots.find(
          (entry) =>
            entry.tool_call_id === "launch-call" &&
            entry.status === "completed" &&
            entry.result === "steered result",
        ),
      "steered completion snapshot",
    );
    const steeredLog = await waitFor(async () => {
      const records = parseWorkerLog(await readFile(logPath, "utf8"));
      return records.some((entry) => entry.event === "interrupt") &&
        records.some(
          (entry) =>
            entry.event === "prompt" && entry.prompt === "steer the active run",
        )
        ? records
        : undefined;
    }, "fake Claude steering input");
    expect(steeredLog).toBeDefined();

    const handoffRuntime = {
      ...runtime,
      conversation_id: "different-conversation",
    };
    const wrongRuntime = {
      ...handoffRuntime,
      agent_id: "different-agent",
    };
    expect(
      await client.sendSubagentMessage({
        runtime: wrongRuntime,
        agent_id: bareAgentId,
        message: "must be rejected",
      }),
    ).toMatchObject({ success: false });
    expect(
      await client.stopSubagent({
        runtime: wrongRuntime,
        agent_id: bareAgentId,
      }),
    ).toMatchObject({ success: false, stopped: false });

    const imagePath = join(home, "resume.png");
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    await writeFile(imagePath, Buffer.from(image, "base64"));
    const resumed = await client.sendSubagentMessage({
      runtime,
      agent_id: bareAgentId,
      message: "resume after idle",
      file_paths: [imagePath],
      tool_call_id: "resume-call",
    });
    expect(resumed).toMatchObject({ success: true, delivery: "resumed" });
    const resumedPrompt = await waitFor(async () => {
      const records = parseWorkerLog(await readFile(logPath, "utf8"));
      return records.find(
        (entry) =>
          entry.event === "prompt" &&
          entry.prompt?.startsWith("resume after idle"),
      );
    }, "fake Claude resumed prompt");
    expect(resumedPrompt.prompt).toContain("resume.png");
    expect(resumedPrompt.image).toBe(image);
    const resumedLaunch = parseWorkerLog(await readFile(logPath, "utf8")).find(
      (entry) =>
        entry.event === "started" && entry.resume === bareAgentId.slice(7),
    );
    expect(resumedLaunch?.skills).toEqual([selected, automatic]);
    const activeResume = await waitFor(
      () =>
        snapshots.find(
          (entry) =>
            entry.tool_call_id === "resume-call" && (entry.event_seq ?? 0) > 0,
        ),
      "resumed worker progress snapshot",
    );
    expect(
      await client.readSubagentEvents({
        runtime,
        subagent_id: activeResume.subagent_id,
        after_seq: 0,
      }),
    ).toMatchObject({
      success: true,
      events: expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "working" }),
      ]),
    });
    expect(
      await client.sendSubagentMessage({
        runtime: handoffRuntime,
        agent_id: bareAgentId,
        message: "finish resumed run",
      }),
    ).toMatchObject({ success: true, delivery: "steered" });
    await waitFor(
      () =>
        [...backgroundTasks.values()].find(
          (task) =>
            task.description === "Continue claude-code session" &&
            task.status === "completed",
        ),
      "resumed background task completion",
    );
    await client.sync({ runtime, recover_approvals: false });
    expect(
      await waitFor(
        () =>
          snapshots.find(
            (entry) =>
              entry.tool_call_id === "resume-call" &&
              entry.status === "completed" &&
              entry.result === "resumed result",
          ),
        "resumed completion snapshot",
      ),
    ).toBeDefined();

    const stopLaunch = await client.launchSubagent({
      runtime,
      args: {
        subagent_type: "claude-code",
        prompt: "hold until stopped",
        description: "stoppable remote fake Claude",
      },
      tool_call_id: "stop-call",
      notify: "caller",
    });
    expect(stopLaunch.success).toBe(true);
    if (!stopLaunch.success) throw new Error(stopLaunch.error);
    const stopAgentId = stopLaunch.agent_id as string;
    const stopTask = backgroundTasks.get(stopLaunch.task_id);
    expect(stopTask?.status).toBe("running");
    const stopped = await client.stopSubagent({
      runtime: handoffRuntime,
      agent_id: stopAgentId,
    });
    expect(stopped).toMatchObject({ success: true, stopped: true });
    await stopTask?.completion;
    expect(stopTask?.status).not.toBe("running");
    expect(
      await waitFor(
        () =>
          snapshots.find(
            (entry) =>
              entry.tool_call_id === "stop-call" && entry.status === "error",
          ),
        "stopped snapshot",
      ),
    ).toBeDefined();
  },
  60_000,
);
