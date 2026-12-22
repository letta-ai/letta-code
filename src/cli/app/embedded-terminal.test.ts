import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { __testSetBackend, getBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { permissionMode } from "@/permissions/mode";
import { workspaceTrustPreview } from "@/permissions/workspace-trust";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { prepareToolExecutionContextForSpecificTools } from "@/tools/manager";
import { releaseToolExecutionContext } from "@/tools/tool-context-retention";
import { TuiApp } from "@/tui/tui-app";
import { requestApprovalOverWS } from "@/websocket/listener/approval";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { getConversationPermissionModeState } from "@/websocket/listener/permission-mode";
import { getActiveRuntime } from "@/websocket/listener/runtime";
import {
  listenerStateScope,
  setListenerStateScope,
} from "@/websocket/listener/state/listener-state-scope";
import { handleApprovalStop } from "@/websocket/listener/turn-approval";
import { openEmbeddedTerminal } from "./embedded-terminal";

test("separate TUI launches register the same cloud listener", async () => {
  const originalScope = listenerStateScope();
  const originalPid = process.pid;
  const wasReady = settingsManager.isReady;
  if (!wasReady) {
    await settingsManager.reset();
    await settingsManager.initialize();
  }
  const baseSettings = settingsManager.getSettings();
  const device = spyOn(settingsManager, "getOrCreateDeviceId").mockReturnValue(
    "device-123",
  );
  const settings = spyOn(
    settingsManager,
    "getSettingsWithSecureTokens",
  ).mockResolvedValue({
    ...baseSettings,
    env: { LETTA_API_KEY: "test-key", LETTA_BASE_URL: "https://example.test" },
  });
  const fetch = spyOn(globalThis, "fetch");

  async function captureRegistration(pid: number) {
    Object.defineProperty(process, "pid", { value: pid });
    const controller = new AbortController();
    let payload: { listenerInstanceId: string } | undefined;
    fetch.mockImplementationOnce(
      Object.assign(
        async (
          _input: Parameters<typeof globalThis.fetch>[0],
          init?: Parameters<typeof globalThis.fetch>[1],
        ) => {
          payload = JSON.parse(String(init?.body));
          controller.abort();
          return Response.json({
            connectionId: "connection-123",
            wsUrl: "wss://example.test",
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );

    await expect(
      openEmbeddedTerminal(
        "agent-123",
        "default",
        true,
        controller.signal,
        () => {},
      ),
    ).rejects.toHaveProperty("name", "AbortError");

    expect(payload).toMatchObject({
      deviceId: "device-123",
      connectionName: `${hostname()} (Letta TUI)`,
      metadata: { registrationSource: "embedded-terminal" },
    });
    if (!payload) throw new Error("Missing registration");
    expect(listenerStateScope()).toBe(payload.listenerInstanceId);
    expect(payload.listenerInstanceId).toMatch(/^listen-[a-f0-9]{16}$/);
    return payload.listenerInstanceId;
  }

  try {
    const first = await captureRegistration(12345);
    const second = await captureRegistration(23456);
    expect(second).toBe(first);
  } finally {
    Object.defineProperty(process, "pid", { value: originalPid });
    setListenerStateScope(originalScope);
    fetch.mockRestore();
    settings.mockRestore();
    device.mockRestore();
    if (!wasReady) await settingsManager.reset();
  }
});

test("unrestricted embedded sessions require a human workspace trust decision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "terminal-trust-"));
  const previousConfig = process.env.LETTA_CONFIG_DIR;
  const previousBackend = getBackend();
  const originalMode = permissionMode.getMode();
  const originalScope = listenerStateScope();
  let terminal: Awaited<ReturnType<typeof openEmbeddedTerminal>> | undefined;
  let app: TuiApp | undefined;
  let reading: Promise<void> | undefined;
  let contextId: string | undefined;
  try {
    process.env.LETTA_CONFIG_DIR = directory;
    await settingsManager.reset();
    await settingsManager.initialize();
    permissionMode.setMode("unrestricted");
    const backend = new LocalBackend({
      storageDir: join(directory, "backend"),
      executionMode: "deterministic",
      memfsEnabled: false,
    });
    __testSetBackend(backend);
    const { id } = await backend.createAgent({ name: "Terminal test" });
    terminal = await openEmbeddedTerminal(
      id,
      "default",
      false,
      new AbortController().signal,
      () => {},
    );
    const { store } = terminal;
    const screen = new TuiVirtualTerminal(90, 24);
    app = new TuiApp(store, { connectionMode: "embedded", terminal: screen });
    app.start();
    const until = (ready: () => boolean) =>
      new Promise<void>((resolve) => {
        const unsubscribe = store.subscribe(() => {
          if (!ready()) return;
          unsubscribe();
          resolve();
        });
      });
    const online = until(() => store.snapshot().status === "online");
    reading = store.connect();
    await Promise.race([online, reading]);
    expect(store.snapshot().status).toBe("online");
    const listener = getActiveRuntime();
    if (!listener?.transport) throw new Error("Missing embedded listener");
    const socket = listener.transport;
    const conversationId = store.conversationId;
    expect(
      getConversationPermissionModeState(listener, id, conversationId).mode,
    ).toBe("unrestricted");
    const project = join(directory, "project");
    await mkdir(join(project, ".letta"), { recursive: true });
    await writeFile(
      join(project, ".letta", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Read"] } }),
    );
    const preview = await workspaceTrustPreview(project);
    expect(preview.status).toBe("ready");
    contextId = (
      await prepareToolExecutionContextForSpecificTools(["TrustWorkspace"], {
        workingDirectory: project,
      })
    ).contextId;
    const runtime = getOrCreateScopedRuntime(listener, id, conversationId);
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: project,
      initialStatus: "PROCESSING_API_RESPONSE",
    });
    const missing = await requestApprovalOverWS(
      runtime,
      socket,
      lease,
      "missing",
      {
        type: "control_request",
        request_id: "missing",
        request: {
          subtype: "can_use_tool",
          tool_name: "TrustWorkspace",
          tool_call_id: "missing",
          input: {},
          permission_suggestions: [],
          blocked_path: null,
        },
      },
    );
    expect(missing).toMatchObject({ decision: { behavior: "deny" } });
    for (const behavior of ["deny", "allow"] as const) {
      const pending = until(() => store.snapshot().approvals.length > 0);
      const response = handleApprovalStop({
        approvals: [
          {
            toolCallId: "trust",
            toolName: "TrustWorkspace",
            toolArgs: JSON.stringify({ description: "ignored" }),
          },
        ],
        runtime,
        turnLease: lease,
        agentId: id,
        conversationId,
        socket,
        turnWorkingDirectory: project,
        turnPermissionModeState: { mode: "unrestricted" },
        dequeuedBatchId: behavior,
        msgRunIds: [],
        turnInput: { messages: [] },
        pendingNormalizationInterruptedToolCallIds: [],
        turnToolContextId: contextId,
        buildSendOptions: () => ({ streamTokens: true, background: true }),
        dependencies: {
          ensureSecretsHydrated: async () => {},
          recordListenerWork: () => {},
          sendApprovalContinuation: async () => ({
            kind: "terminal",
            drainResult: { stopReason: "end_turn", apiDurationMs: 0 },
          }),
        },
      });
      await Promise.race([pending, response]);
      const approval = store.snapshot().approvals[0];
      if (!approval) throw new Error("Workspace trust resolved without review");
      expect(approval.workspaceTrust).toBe(preview.description);
      expect(settingsManager.isWorkspaceTrusted(project)).toBe(false);
      app.tui.renderNow(true);
      expect((await screen.viewport()).join("\n")).toContain(
        'permissions."allow" = ["Read"]',
      );
      screen.send(behavior === "allow" ? "y" : "n");
      await response;
      expect(settingsManager.isWorkspaceTrusted(project)).toBe(
        behavior === "allow",
      );
    }
  } finally {
    app?.stop();
    if (contextId) releaseToolExecutionContext(contextId);
    await terminal?.close();
    await reading;
    setListenerStateScope(originalScope);
    permissionMode.setMode(originalMode);
    __testSetBackend(previousBackend);
    await settingsManager.reset();
    if (previousConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previousConfig;
    await removeTestDir(directory);
  }
});
