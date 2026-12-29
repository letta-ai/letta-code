import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "@/backend/local/local-store";
import { getLocalBackendMemoryFilesystemRoot } from "@/backend/local/paths";
import {
  parseHeadlessStreamJsonEvents,
  resolveHeadlessCliInvocation,
  runHeadlessCli,
} from "@/test-utils/headless-cli-runner";
import { createIsolatedCliTestEnv } from "@/test-utils/test-process-env";

interface ChatRequest {
  model: string;
  messages: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string } }>;
}

const WORKER_PROMPT = "Write the local Dream test fixture";
const WORKFLOW_SCRIPT = `export const meta = { name: "local-dream-test", description: "Write a memory file" };
return await agent(${JSON.stringify(WORKER_PROMPT)}, { effort: "low" });`;
const MEMORY_FILENAME = "worker.md";
const MEMORY_CONTENT =
  "---\nname: worker\ndescription: Test fixture\n---\nlocal worker\n";

function chatStream(
  model: string,
  reply: { content: string } | { name: string; args: object; id: string },
): Response {
  const toolCalls = "name" in reply;
  const delta = toolCalls
    ? {
        tool_calls: [
          {
            index: 0,
            id: reply.id,
            type: "function",
            function: {
              name: reply.name,
              arguments: JSON.stringify(reply.args),
            },
          },
        ],
      }
    : reply;
  const chunks = [
    {
      choices: [{ index: 0, delta: { role: "assistant", ...delta } }],
    },
    {
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: toolCalls ? "tool_calls" : "stop",
        },
      ],
    },
    {
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    },
  ];
  const events = chunks
    .map(
      (chunk) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1,
          model,
          ...chunk,
        })}\n\n`,
    )
    .join("");
  return new Response(`${events}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("local Dream gives its Workflow worker the parent MemFS", async () => {
  const root = await mkdtemp(join(tmpdir(), "letta-local-dream-"));
  const configDir = join(root, "config");
  const storeDir = join(configDir, "lc-local-backend");
  const corpus = join(root, "corpus");
  const workerTools = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/models" || path === "/v1/models") {
        return Response.json({
          data: [{ id: "policy", meta: { n_ctx: 65536 } }],
        });
      }
      if (path !== "/v1/chat/completions")
        return new Response(null, { status: 404 });
      const {
        messages,
        model,
        tools = [],
      } = (await request.json()) as ChatRequest;
      const results = messages.filter((message) => message.role === "tool");
      const worker = messages.some(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes(WORKER_PROMPT),
      );
      if (!worker) {
        return chatStream(
          model,
          results.length
            ? {
                content: results[0]?.content.includes("memory written")
                  ? "dream complete"
                  : "workflow failed",
              }
            : {
                name: "Workflow",
                args: { script: WORKFLOW_SCRIPT },
                id: "call_workflow",
              },
        );
      }

      for (const tool of tools) workerTools.add(tool.function.name);
      if (results.length === 0) {
        return chatStream(model, {
          name: "Bash",
          args: {
            command: `test -z "\${LETTA_API_KEY+x}" && test -f "$MEMORY_DIR/MEMORY.md" && printf "%s" "$MEMORY_DIR"`,
          },
          id: "call_worker_bash",
        });
      }
      if (results.length === 1) {
        return chatStream(model, {
          name: "Write",
          args: {
            file_path: join(results[0]?.content.trim() ?? "", MEMORY_FILENAME),
            content: MEMORY_CONTENT,
          },
          id: "call_worker_write",
        });
      }
      return chatStream(model, {
        content: results[1]?.content.includes("Successfully wrote")
          ? "memory written"
          : "write failed",
      });
    },
  });

  try {
    const cliPath = resolveHeadlessCliInvocation().at(-1);
    await mkdir(corpus);
    await writeFile(join(corpus, "trace.json"), "{}");
    await writeFile(
      join(root, "bunfig.toml"),
      '[loader]\n".md" = "text"\n".mdx" = "text"\n".txt" = "text"\n',
    );
    const { code, stdout, stderr } = await runHeadlessCli({
      cwd: root,
      env: createIsolatedCliTestEnv({
        HOME: root,
        LETTA_CONFIG_DIR: configDir,
        LETTA_CLI_PATH: cliPath,
        LETTA_SKIP_KEYCHAIN_CHECK: "1",
        LLAMA_CPP_BASE_URL: new URL("/v1", server.url).href,
        DO_NOT_TRACK: "1",
      }),
      args: [
        "dream",
        corpus,
        "--backend",
        "local",
        "--model",
        "llama-cpp/policy",
        "--worker-tools",
        "Bash,Read,Write,Edit",
        "--worker-compaction-mode",
        "self_compact_all",
        "--lock-worker-effort",
        "--reasoning-effort",
        "max",
        "--budget-usd",
        "1",
        "--output-format",
        "stream-json",
      ],
    });
    expect(code, stdout + stderr).toBe(0);
    const events = parseHeadlessStreamJsonEvents(stdout);
    const init = events.find((event) => event.subtype === "init");
    const agentId = String(init?.agent_id);
    expect(init).toMatchObject({
      agent_id: expect.stringMatching(/^agent-local-/),
      memfs_enabled: true,
    });
    expect(
      events.find((event) => event.type === "result"),
      stdout + stderr,
    ).toMatchObject({
      result: "dream complete",
    });
    expect([...workerTools].sort()).toEqual(["Bash", "Edit", "Read", "Write"]);
    const memoryDir = getLocalBackendMemoryFilesystemRoot(agentId, storeDir);
    expect(await readFile(join(memoryDir, MEMORY_FILENAME), "utf8")).toBe(
      MEMORY_CONTENT,
    );
    const store = new LocalStore(agentId, {
      storageDir: storeDir,
      seedDefaultAgent: false,
    });
    expect(
      store.retrieveAgentRecord(agentId).compaction_settings?.mode,
    ).toBeUndefined();
    const worker = store.listConversations().find((c) => c.agent_id === null);
    if (!worker) throw new Error("Missing Workflow worker");
    expect(
      store.retrieveExecutionAgentRecord(worker.id, `agent-free:${worker.id}`)
        .compaction_settings,
    ).toEqual({ mode: "self_compact_all" });
    expect(store.listConversations()).toContainEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^local-conv-/),
        agent_id: null,
        parent_agent_id: agentId,
        model_settings: expect.objectContaining({ reasoning_effort: "max" }),
      }),
    );
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

test("local Dream runs OpenRouter orchestrator alongside openai-compatible worker with separate auth and >128k context", async () => {
  const root = await mkdtemp(join(tmpdir(), "letta-local-dream-or-compat-"));
  const configDir = join(root, "config");
  const storeDir = join(configDir, "lc-local-backend");
  const corpus = join(root, "corpus");
  const orchAuth: Array<string | null> = [];
  const workerAuth: Array<string | null> = [];
  const WORKER_HANDLE = "openai-compatible/policy";
  const MIXED_WORKFLOW_SCRIPT = `export const meta = { name: "local-dream-mixed", description: "Write a memory file via openai-compatible worker" };
return await agent(${JSON.stringify(WORKER_PROMPT)}, { model: ${JSON.stringify(WORKER_HANDLE)} });`;

  const orchServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      orchAuth.push(request.headers.get("authorization"));
      if (new URL(request.url).pathname !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      const { messages, model } = (await request.json()) as ChatRequest;
      const results = messages.filter((message) => message.role === "tool");
      return chatStream(
        model,
        results.length
          ? {
              content: results[0]?.content.includes("memory written")
                ? "mixed dream complete"
                : "workflow failed",
            }
          : {
              name: "Workflow",
              args: { script: MIXED_WORKFLOW_SCRIPT },
              id: "call_workflow",
            },
      );
    },
  });

  const workerServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      workerAuth.push(request.headers.get("authorization"));
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "policy",
              context_length: 262136,
              max_output_tokens: 32768,
              reasoning: { default_enabled: true },
            },
          ],
        });
      }
      if (path !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      const { messages, model } = (await request.json()) as ChatRequest;
      const results = messages.filter((message) => message.role === "tool");
      if (results.length === 0) {
        return chatStream(model, {
          name: "Bash",
          args: { command: 'printf "%s" "$MEMORY_DIR"' },
          id: "call_worker_bash",
        });
      }
      if (results.length === 1) {
        return chatStream(model, {
          name: "Write",
          args: {
            file_path: join(results[0]?.content.trim() ?? "", MEMORY_FILENAME),
            content: MEMORY_CONTENT,
          },
          id: "call_worker_write",
        });
      }
      return chatStream(model, {
        content: results[1]?.content.includes("Successfully wrote")
          ? "memory written"
          : "write failed",
      });
    },
  });

  try {
    const cliPath = resolveHeadlessCliInvocation().at(-1);
    await mkdir(corpus);
    await writeFile(join(corpus, "trace.json"), "{}");
    await writeFile(
      join(root, "bunfig.toml"),
      '[loader]\n".md" = "text"\n".mdx" = "text"\n".txt" = "text"\n',
    );
    const baseEnv = createIsolatedCliTestEnv({
      HOME: root,
      LETTA_CONFIG_DIR: configDir,
      LETTA_CLI_PATH: cliPath,
      LETTA_SKIP_KEYCHAIN_CHECK: "1",
      OPENROUTER_BASE_URL: new URL("/v1", orchServer.url).href,
      OPENROUTER_API_KEY: "or-orch-token",
      OPENAI_COMPATIBLE_BASE_URL: new URL("/v1", workerServer.url).href,
      OPENAI_COMPATIBLE_API_KEY: "compat-worker-token",
      DO_NOT_TRACK: "1",
    });

    const listed = await runHeadlessCli({
      cwd: root,
      env: baseEnv,
      args: ["model", "list", "--backend", "local"],
    });
    expect(listed.code, listed.stdout + listed.stderr).toBe(0);
    expect(listed.stdout).toContain("openai-compatible/policy");
    expect(listed.stdout).toContain("262136");

    const { code, stdout, stderr } = await runHeadlessCli({
      cwd: root,
      env: baseEnv,
      args: [
        "dream",
        corpus,
        "--backend",
        "local",
        "--model",
        "openrouter/moonshotai/kimi-k2.7-code",
        "--allowed-worker-models",
        WORKER_HANDLE,
        "--worker-tools",
        "Bash,Read,Write,Edit",
        "--output-format",
        "stream-json",
      ],
    });
    expect(code, stdout + stderr).toBe(0);
    const events = parseHeadlessStreamJsonEvents(stdout);
    const init = events.find((event) => event.subtype === "init");
    const agentId = String(init?.agent_id);
    expect(
      events.find((event) => event.type === "result"),
      stdout + stderr,
    ).toMatchObject({ result: "mixed dream complete" });
    const memoryDir = getLocalBackendMemoryFilesystemRoot(agentId, storeDir);
    expect(await readFile(join(memoryDir, MEMORY_FILENAME), "utf8")).toBe(
      MEMORY_CONTENT,
    );
    expect(orchAuth.length).toBeGreaterThan(0);
    expect(orchAuth.every((h) => h === "Bearer or-orch-token")).toBe(true);
    expect(workerAuth.length).toBeGreaterThan(0);
    expect(workerAuth.every((h) => h === "Bearer compat-worker-token")).toBe(
      true,
    );
    const store = new LocalStore(agentId, {
      storageDir: storeDir,
      seedDefaultAgent: false,
    });
    expect(store.listConversations()).toContainEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^local-conv-/),
        agent_id: null,
        parent_agent_id: agentId,
        model: WORKER_HANDLE,
      }),
    );
  } finally {
    orchServer.stop(true);
    workerServer.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
