import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  getExecutionContextById,
  prepareToolExecutionContextForModel,
} from "@/tools/manager";
import type { InputCreateMessagePayload } from "@/types/input-create-message";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { getAppServerInfoResponse } from "./commands/app-server-info";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  getInputExternalTools,
  rejectPendingExternalToolCalls,
  resolveRuntimeToolContextOptions,
  updateRuntimeExternalTools,
} from "./external-tools";
import { routeInputFrame } from "./input-frame-router";
import { restoreInputRuntimeState } from "./input-runtime-state";
import { createRuntime } from "./lifecycle";
import { getPendingTeleports } from "./pending-teleports";
import { setActiveRuntime } from "./runtime";

async function withInputListener(
  run: (fixture: {
    listener: ReturnType<typeof createRuntime>;
    sent: unknown[];
    send: (
      scope: { agent_id: string; conversation_id: string },
      fields?: Partial<InputCreateMessagePayload>,
      id?: string,
    ) => Promise<unknown>;
    tools: (scope: {
      agent_id: string;
      conversation_id: string;
    }) => Promise<Map<string, unknown> | undefined>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "input-tools-"));
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "test",
  });
  const listener = createRuntime();
  await JournalInputLedger.attach(
    store,
    listener.acceptedInputDispositionLedger,
  );
  setActiveRuntime(listener);
  const sent: unknown[] = [];
  const socket = { readyState: 1, send: () => {} } as unknown as WebSocket;
  const opts = {
    connectionId: "conn-admission",
    wsUrl: "local://test",
    deviceId: "device",
    connectionName: "test",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime: listener,
    connectionId: opts.connectionId,
    writer: socket,
    options: opts,
  });
  markListenerConnectionInitialized(listener, opts.connectionId);
  const send = async (
    scope: { agent_id: string; conversation_id: string },
    fields: Partial<InputCreateMessagePayload> = {},
    id: string = crypto.randomUUID(),
  ) => {
    await routeInputFrame({
      runtime: listener,
      socket,
      opts,
      connectionId: opts.connectionId,
      frameBytes: 1024,
      parsed: {
        type: "input",
        request_id: id,
        runtime: scope,
        payload: {
          kind: "create_message",
          messages: [{ role: "user", content: id, client_message_id: id }],
          ...fields,
        },
      },
      getOrCreateScopedRuntime,
      handleApprovalResponseInput: async () => false,
      stampInboundUserMessageOtids: (message) => message,
      processQueuedTurn: async () => {},
      processIncomingMessage: async () => {},
      runDetachedListenerTask: () => {},
      trackListenerError: () => {},
      safeSocketSend: (_socket, payload) => {
        sent.push(payload);
        return true;
      },
    });
    return sent.at(-1);
  };
  const tools = async (scope: {
    agent_id: string;
    conversation_id: string;
  }) => {
    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      {
        ...resolveRuntimeToolContextOptions(listener, scope, "conn-admission"),
        runtimeContext: {
          agentId: scope.agent_id,
          conversationId: scope.conversation_id,
        },
      },
    );
    return getExecutionContextById(prepared.contextId)?.externalTools;
  };
  try {
    await run({ listener, sent, send, tools });
  } finally {
    rejectPendingExternalToolCalls(listener, "test cleanup");
    setActiveRuntime(null);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("admission installs changed tool hashes, preserves warm settings and clears an empty list", async () => {
  const scope = { agent_id: "agent-input", conversation_id: "conv-input" };
  await withInputListener(async ({ listener, send, tools }) => {
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    const input = async (fields: Partial<InputCreateMessagePayload> = {}) => {
      expect(await send(scope, fields)).toMatchObject({
        type: "input_accepted",
        accepted: true,
      });
      return tools(scope);
    };
    expect(
      getAppServerInfoResponse("info").capabilities.input_external_tools,
    ).toBe(true);
    const tool = { name: "first", description: "First", parameters: {} };
    const settings = { skill_sources: ["bundled"] as const };
    const first = (
      await input({
        external_tools: { hash: "1", tools: [tool] },
        runtime_settings: settings,
      })
    )?.get("first");
    expect(first).toBeDefined();
    const sources = runtime.skillSources;
    expect(
      (
        await input({
          external_tools: { hash: "1", tools: [] },
          runtime_settings: settings,
        })
      )?.get("first"),
    ).toBe(first);
    expect(runtime.skillSources).toBe(sources);
    expect((await input())?.get("first")).toBe(first);
    const replaced = await input({
      external_tools: { hash: "2", tools: [{ ...tool, name: "second" }] },
    });
    expect(replaced?.has("first")).toBe(false);
    expect(replaced?.has("second")).toBe(true);
    expect(
      (await input({ external_tools: { hash: "3", tools: [] } }))?.size,
    ).toBe(0);
  });
});

test("duplicate and switching-rejected inputs never apply their input settings", async () => {
  const scope = { agent_id: "agent-input", conversation_id: "conv-order" };
  await withInputListener(async ({ listener, send }) => {
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    const policy = (allow: string) => ({
      runtime_settings: { tool_policy: { allowlist: [allow] } },
      external_tools: {
        hash: allow,
        tools: [{ name: allow, description: allow, parameters: {} }],
      },
    });
    const allowlist = () =>
      resolveRuntimeToolContextOptions(listener, scope).clientToolAllowlist;
    expect(await send(scope, policy("one"), "first")).toMatchObject({
      accepted: true,
    });
    expect(await send(scope, policy("two"), "second")).toMatchObject({
      accepted: true,
    });
    expect(await send(scope, policy("one"), "first")).toMatchObject({
      accepted: true,
      duplicate_owner_live: true,
    });
    expect(allowlist()).toEqual(["two"]);
    expect(getInputExternalTools(listener, scope)?.hash).toBe("two");

    getPendingTeleports(listener).set("switch", {
      teleportId: "switch",
      connectionId: "conn-admission",
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      requestedAt: Date.now(),
      drainAcceptedInputs: false,
      activeTurn: false,
    });
    expect(await send(scope, policy("three"))).toMatchObject({
      accepted: false,
      error: "Conversation is switching computers",
    });
    expect(allowlist()).toEqual(["two"]);
    expect(getInputExternalTools(listener, scope)?.hash).toBe("two");
    expect(runtime.inputRuntimeSettings?.tool_policy?.allowlist).toEqual([
      "two",
    ]);
  });
});

test("conversations sharing one listener keep distinct input tools, settings and routing", async () => {
  const agent_id = "agent-input";
  const a = { agent_id, conversation_id: "conv-a" };
  const b = { agent_id, conversation_id: "conv-b" };
  await withInputListener(async ({ listener, send, tools }) => {
    for (const [scope, name] of [
      [a, "alpha"],
      [b, "beta"],
    ] as const)
      expect(
        await send(scope, {
          external_tools: {
            hash: name,
            tools: [{ name, description: name, parameters: {} }],
          },
          runtime_settings: { tool_policy: { allowlist: [name] } },
          routing_context: { thread: name },
        }),
      ).toMatchObject({ accepted: true });
    for (const [scope, name, other] of [
      [a, "alpha", "beta"],
      [b, "beta", "alpha"],
    ] as const) {
      const visible = await tools(scope);
      expect(visible?.has(name)).toBe(true);
      expect(visible?.has(other)).toBe(false);
      expect(
        resolveRuntimeToolContextOptions(listener, scope).clientToolAllowlist,
      ).toEqual([name]);
      const runtime = getOrCreateScopedRuntime(
        listener,
        scope.agent_id,
        scope.conversation_id,
      );
      expect(
        runtime.queueRuntime.items.map(
          (item) => item.kind === "message" && item.routingContext,
        ),
      ).toEqual([{ thread: name }]);
    }
  });
});

test("external tool updates clear the input tool policy while retaining other runtime settings", () => {
  const listener = createRuntime();
  const agentId = "agent-input";
  const mixed = getOrCreateScopedRuntime(listener, agentId, "mixed-settings");
  const policyOnly = getOrCreateScopedRuntime(listener, agentId, "policy-only");
  const settings = { cwd: process.cwd(), skill_sources: ["bundled"] as const };
  const policy = { allowlist: ["reply"] };
  mixed.inputRuntimeSettings = { ...settings, tool_policy: policy };
  policyOnly.inputRuntimeSettings = { tool_policy: policy };

  updateRuntimeExternalTools(listener, "conn-admission", [
    {
      runtimes: [
        { agent_id: agentId, conversation_id: mixed.conversationId },
        { agent_id: agentId, conversation_id: policyOnly.conversationId },
      ],
      external_tools: [],
    },
  ]);

  expect(mixed.inputRuntimeSettings).toEqual(settings);
  expect(policyOnly.inputRuntimeSettings).toBeUndefined();
});

test("the prior input tool policy stays enforced while new settings apply and after they fail", async () => {
  const listener = createRuntime();
  const scope = { agent_id: "agent-input", conversation_id: "policy-apply" };
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const prior = {
    tool_policy: { allowlist: ["reply"], exclude_interactive: true },
  };
  runtime.inputRuntimeSettings = prior;
  const enforced = () => {
    const options = resolveRuntimeToolContextOptions(listener, scope);
    expect(options.clientToolAllowlist).toEqual(["reply"]);
    expect(options.exclude?.length).toBeGreaterThan(0);
  };
  let lost = false;
  const applying = restoreInputRuntimeState(
    runtime,
    "conn-admission",
    { readyState: 1, send: () => {} } as unknown as WebSocket,
    { runtime_settings: { tool_policy: { allowlist: ["other"] } } },
    () => {
      if (lost) throw new Error("turn owner lost");
    },
  );
  enforced();
  lost = true;
  await expect(applying).rejects.toThrow("turn owner lost");
  expect(runtime.inputRuntimeSettings).toBe(prior);
  enforced();
});
