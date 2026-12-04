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
  rejectPendingExternalToolCalls,
  resolveRuntimeToolContextOptions,
  updateRuntimeExternalTools,
} from "./external-tools";
import { routeInputFrame } from "./input-frame-router";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";

test("admission installs changed tool hashes, preserves warm settings and clears an empty list", async () => {
  const root = await mkdtemp(join(tmpdir(), "input-tools-"));
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "test",
  });
  const scope = { agent_id: "agent-input", conversation_id: "conv-input" };
  const listener = createRuntime();
  await JournalInputLedger.attach(
    store,
    listener.acceptedInputDispositionLedger,
  );
  setActiveRuntime(listener);
  try {
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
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
    const input = async (fields: Partial<InputCreateMessagePayload> = {}) => {
      const id = crypto.randomUUID();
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
      expect(sent.at(-1)).toMatchObject({
        type: "input_accepted",
        accepted: true,
      });
      const prepared = await prepareToolExecutionContextForModel(
        "anthropic/claude-sonnet-4",
        {
          ...resolveRuntimeToolContextOptions(
            listener,
            scope,
            "conn-admission",
          ),
          runtimeContext: {
            agentId: scope.agent_id,
            conversationId: scope.conversation_id,
          },
        },
      );
      return getExecutionContextById(prepared.contextId)?.externalTools;
    };
    expect(
      getAppServerInfoResponse("info").capabilities.input_external_tools,
    ).toBe(true);
    const tool = { name: "first", description: "First", parameters: {} };
    const tools = [tool];
    const settings = { skill_sources: ["bundled"] as const };
    const first = (
      await input({
        external_tools: { hash: "1", tools },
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
  } finally {
    rejectPendingExternalToolCalls(listener, "test cleanup");
    setActiveRuntime(null);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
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
