import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import WebSocket from "ws";
import {
  AppServerClient,
  type AppServerSocketConstructor,
} from "@/app-server-client";
import { __testSetBackend, type AgentCreateBody } from "@/backend";
import {
  createAssistantMessageStream,
  type HeadlessTurnExecutorInput,
} from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local";
import { settingsManager } from "@/settings-manager";
import { TestDirectory } from "@/test-utils/test-fs";
import type {
  ExternalToolCallRequestMessage,
  InlineExternalTools,
  RuntimeScope,
} from "@/types/protocol_v2";
import { type AppServerHandle, startAppServer } from "@/websocket/app-server";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { getActiveRuntime } from "./runtime";

function tools(name: string, hash = "v1"): InlineExternalTools {
  return {
    hash,
    tools: [
      {
        name,
        description: "Look up a record",
        parameters: { type: "object", properties: {} },
        auto_background: false,
      },
    ],
  };
}

let home: TestDirectory;
let server: AppServerHandle;
let client: AppServerClient;
let backend: LocalBackend;
let agentId: string;
let beforeToolResult: (() => Promise<void>) | undefined;
const previous = new Map<string, string | undefined>();
const requests: HeadlessTurnExecutorInput[] = [];
const calls: ExternalToolCallRequestMessage[] = [];
const issue = new Map<string, string>();

beforeEach(async () => {
  home = new TestDirectory();
  for (const [name, value] of Object.entries({
    LETTA_CONFIG_DIR: home.resolve("config"),
    LETTA_LISTENER_STATE_JOURNAL: "1",
    LETTA_SCRATCHPAD: home.path,
    LETTA_DISABLE_MODS: "1",
    LETTA_DISABLE_CRON_SCHEDULER: "1",
  })) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  await settingsManager.reset();
  await settingsManager.initialize();
  backend = new LocalBackend({
    storageDir: home.resolve("store"),
    memfsEnabled: false,
    executor: {
      async execute(input) {
        requests.push(input);
        const name = issue.get(input.conversationId);
        if (!name) return createAssistantMessageStream();
        issue.delete(input.conversationId);
        return {
          controller: new AbortController(),
          async *[Symbol.asyncIterator]() {
            yield {
              message_type: "approval_request_message",
              tool_call: {
                tool_call_id: `call-${name}`,
                name,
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
  const agent = await backend.createAgent({
    name: "Test",
    model: "anthropic/claude-sonnet-4-6",
    system: "Use tools.",
  } as AgentCreateBody);
  agentId = agent.id;
  settingsManager.setMemfsEnabled(agent.id, false);
  server = await startAppServer({ listen: "ws://127.0.0.1:0" });
  client = await new AppServerClient({
    url: server.controlUrl,
    WebSocket: WebSocket as unknown as AppServerSocketConstructor,
  }).connect();
  client.onExternalToolCall(async (call) => {
    await beforeToolResult?.();
    calls.push(call);
    return { content: [{ type: "text", text: `result-${call.tool_name}` }] };
  });
});

afterEach(async () => {
  const store =
    getActiveRuntime()?.acceptedInputDispositionLedger.journal?.store;
  client?.close();
  await server?.close();
  await store?.close();
  __testSetBackend(null);
  await settingsManager.reset();
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  previous.clear();
  calls.length = 0;
  requests.length = 0;
  issue.clear();
  beforeToolResult = undefined;
  home.cleanup();
});

async function conversation() {
  const { id } = await backend.createConversation({ agent_id: agentId });
  return { agent_id: agentId, conversation_id: id };
}

function finished(runtime: RuntimeScope, remaining = 1) {
  return new Promise<void>((resolve, reject) => {
    const off = client.onMessage((message) => {
      if (
        message.type !== "turn_finished" ||
        message.runtime.conversation_id !== runtime.conversation_id
      )
        return;
      if (--remaining > 0 && message.stop_reason !== "error") return;
      off();
      if (message.stop_reason === "error")
        reject(new Error(JSON.stringify(message)));
      else resolve();
    });
  });
}

async function submit(
  runtime: RuntimeScope,
  external_tools?: InlineExternalTools,
  client_tool_allowlist?: string[],
) {
  const done = finished(runtime);
  const ack = await client.submitInput({
    runtime,
    payload: {
      kind: "create_message",
      external_tools,
      client_tool_allowlist,
      messages: [{ role: "user", content: "Look up a record" }],
    },
  });
  expect(ack.accepted).toBe(true);
  await done;
}

function sentTools(runtime: RuntimeScope) {
  return requests
    .filter((input) => input.conversationId === runtime.conversation_id)
    .map(({ body }) =>
      (body && "client_tools" in body ? (body.client_tools ?? []) : [])
        .map((tool) => tool.name)
        .filter((name) => name.startsWith("lookup_")),
    );
}

test("concurrent inputs with the same hash route only their own tools without runtime start", async () => {
  expect((await client.info()).capabilities.input_external_tools).toBe(true);
  const a = await conversation();
  const b = await conversation();
  issue.set(a.conversation_id, "lookup_a");
  issue.set(b.conversation_id, "lookup_b");
  await Promise.all([
    submit(a, tools("lookup_a")),
    submit(b, tools("lookup_b")),
  ]);
  expect(calls).toHaveLength(2);
  expect(calls).toContainEqual(
    expect.objectContaining({ runtime: a, tool_name: "lookup_a" }),
  );
  expect(calls).toContainEqual(
    expect.objectContaining({ runtime: b, tool_name: "lookup_b" }),
  );
  expect(sentTools(a)).toEqual([["lookup_a"], ["lookup_a"]]);
  expect(sentTools(b)).toEqual([["lookup_b"], ["lookup_b"]]);
  await submit(a);
  expect(sentTools(a).at(-1)).toEqual([]);
});

async function registerLookup(runtime: RuntimeScope) {
  expect(
    (
      await client.runtimeStart({
        ...runtime,
        external_tools: [tools("lookup_registered")],
        execution_settings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
        },
        recover_approvals: false,
      })
    ).success,
  ).toBe(true);
}

test("a warm runtime reuses equal hashes, replaces or clears changed ones, and falls back to registered tools on omission", async () => {
  const runtime = await conversation();
  await registerLookup(runtime);
  await submit(runtime, tools("lookup_inline"));
  await submit(runtime, { hash: "v1", tools: [] });
  await submit(runtime, tools("lookup_changed", "v2"), []);
  await submit(runtime, tools("lookup_changed", "v2"));
  await submit(runtime, { hash: "v3", tools: [] });
  await submit(runtime);
  expect(sentTools(runtime)).toEqual([
    ["lookup_inline"],
    ["lookup_inline"],
    [],
    ["lookup_changed"],
    [],
    ["lookup_registered"],
  ]);
});

test("resuming an interrupted approval uses the inline tool and carries it into the continuation", async () => {
  const runtime = await conversation();
  issue.set(runtime.conversation_id, "lookup_resume");
  await client.info();
  const stream = await backend.createConversationMessageStream(
    runtime.conversation_id,
    {
      messages: [{ role: "user", content: "Look up a record" }],
      streaming: true,
    },
  );
  await Array.fromAsync(stream);
  createInterruptedTurnStore().write({
    agentId,
    conversationId: runtime.conversation_id,
    workingDirectory: home.path,
    runId: null,
    toolCallIds: ["call-lookup_resume"],
    unstartedToolCallIds: ["call-lookup_resume"],
    results: [],
    requestOtid: crypto.randomUUID(),
  });
  const done = new Promise<void>((resolve) => {
    const off = client.onMessage((message) => {
      if (
        message.type === "update_loop_status" &&
        message.runtime.conversation_id === runtime.conversation_id &&
        message.loop_status.status === "WAITING_ON_INPUT"
      ) {
        off();
        resolve();
      }
    });
  });
  expect(
    (
      await client.sync({
        runtime,
        resume_interrupted_turn: true,
        external_tools: tools("lookup_resume"),
      })
    ).success,
  ).toBe(true);
  await done;
  expect(calls.map((call) => call.tool_call_id)).toEqual([
    "call-lookup_resume",
  ]);
  expect(sentTools(runtime)).toEqual([[], ["lookup_resume"]]);
  const body = requests.at(-1)?.body;
  expect(body && "messages" in body && body.messages).toMatchObject([
    { type: "approval", approvals: [{ tool_return: "result-lookup_resume" }] },
  ]);
});

test("another connection's runtime policy cannot restrict an inline turn", async () => {
  const runtime = await conversation();
  const other = await new AppServerClient({
    url: server.controlUrl,
    WebSocket: WebSocket as unknown as AppServerSocketConstructor,
  }).connect();
  try {
    const registration = {
      ...runtime,
      tool_policy: { allowlist: [] },
      execution_settings: {
        allowed_tools: [],
        disallowed_tools: [],
        disable_memory_guard: false,
      },
      recover_approvals: false,
    };
    expect((await other.runtimeStart(registration)).success).toBe(true);
    issue.set(runtime.conversation_id, "lookup_private");
    await submit(runtime, tools("lookup_private"));
    expect(calls.map((call) => call.tool_name)).toEqual(["lookup_private"]);
    expect((await client.runtimeStart(registration)).success).toBe(true);
    await submit(runtime, tools("lookup_private"));
    expect(sentTools(runtime)).toEqual([
      ["lookup_private"],
      ["lookup_private"],
      [],
    ]);
  } finally {
    other.close();
  }
});

test("inline sync declines when autonomous recovery already owns the turn", async () => {
  const runtime = await conversation();
  await client.info();
  const listener = getActiveRuntime();
  if (!listener) throw new Error("Missing listener");
  const scoped = getOrCreateScopedRuntime(
    listener,
    agentId,
    runtime.conversation_id,
  );
  const lease = scoped.turnLifecycle.begin({
    origin: "approval_recovery",
    workingDirectory: home.path,
  });
  try {
    const response = await client.sync({
      runtime,
      resume_interrupted_turn: true,
      external_tools: tools("lookup_resume"),
    });
    expect(response.success).toBe(false);
    expect(response.error).toBeDefined();
    expect(scoped.turnLifecycle.currentLease).toBe(lease);
    expect(lease.inlineExternalTools).toBeUndefined();
    expect((await client.sync({ runtime })).success).toBe(true);
  } finally {
    scoped.turnLifecycle.finish(lease, "end_turn");
  }
});

test.each(["hash", "allowlist"])(
  "a changed tool %s during a call waits for a separate turn",
  async (change) => {
    const runtime = await conversation();
    issue.set(runtime.conversation_id, "lookup_first");
    beforeToolResult = async () => {
      const ack = await client.submitInput({
        runtime,
        payload: {
          kind: "create_message",
          external_tools:
            change === "hash"
              ? tools("lookup_next", "v2")
              : tools("lookup_first"),
          client_tool_allowlist: change === "allowlist" ? [] : undefined,
          messages: [{ role: "user", content: "Next record" }],
        },
      });
      expect(ack.accepted).toBe(true);
    };
    const done = finished(runtime, 2);
    await submit(runtime, tools("lookup_first"));
    await done;
    expect(sentTools(runtime)).toEqual([
      ["lookup_first"],
      ["lookup_first"],
      change === "hash" ? ["lookup_next"] : [],
    ]);
  },
);

test.each(["registered", "inline"])(
  "%s tools stay active when a second client steers with the opposite tool configuration",
  async (start) => {
    const runtime = await conversation();
    const inline = tools("lookup_inline");
    const activeTool =
      start === "registered" ? "lookup_registered" : "lookup_inline";
    if (start === "registered") await registerLookup(runtime);
    const other = await new AppServerClient({
      url: server.controlUrl,
      WebSocket: WebSocket as unknown as AppServerSocketConstructor,
    }).connect();
    try {
      issue.set(runtime.conversation_id, activeTool);
      beforeToolResult = async () => {
        const ack = await other.submitInput({
          runtime,
          payload: {
            kind: "create_message",
            external_tools: start === "registered" ? inline : undefined,
            messages: [{ role: "user", content: "STOP" }],
          },
        });
        expect(ack.accepted).toBe(true);
      };
      await submit(runtime, start === "inline" ? inline : undefined);
      const body = requests[1]?.body;
      expect(body && "messages" in body && body.messages).toMatchObject([
        {
          type: "approval",
          approvals: [{ tool_return: `result-${activeTool}` }],
        },
        { role: "user", content: "STOP" },
      ]);
      expect(sentTools(runtime)).toEqual([[activeTool], [activeTool]]);
    } finally {
      other.close();
    }
  },
);

test("queued inputs with and without inline tools start separate turns when the listener returns to idle", async () => {
  const runtime = await conversation();
  await registerLookup(runtime);
  issue.set(runtime.conversation_id, "lookup_registered");
  beforeToolResult = async () => {
    for (const external_tools of [undefined, tools("lookup_inline")]) {
      const ack = await client.submitInput({
        runtime,
        payload: {
          kind: "create_message",
          external_tools,
          messages: [
            { role: "user", content: external_tools ? "Inline" : "Registered" },
          ],
        },
      });
      expect(ack.accepted).toBe(true);
    }
  };
  const done = finished(runtime, 3);
  await submit(runtime, undefined, ["lookup_registered"]);
  await done;
  expect(sentTools(runtime)).toEqual([
    ["lookup_registered"],
    ["lookup_registered"],
    ["lookup_registered"],
    ["lookup_inline"],
  ]);
});
