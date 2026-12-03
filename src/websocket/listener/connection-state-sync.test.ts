import { expect, mock, spyOn, test } from "bun:test";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import {
  completeInitialConnectionStartup,
  emitInitialConnectionState,
  replaySubscribedConnectionState,
} from "./connection-state-sync";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { deviceGitContextCache } from "./device-git-context";
import {
  createRuntime,
  startConnectedListenerRuntime,
  stopRuntime,
} from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type { ListenerTransport, LocalTransport } from "./transport";
import type { StartListenerOptions } from "./types";

class MockTransport implements LocalTransport {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

test("an adopted connection starts recorded recovery even when process services already exist", async () => {
  const runtime = createRuntime();
  const transport = new MockTransport();
  const options: StartListenerOptions = {
    connectionId: "conn-adopted",
    wsUrl: "local://app-server",
    deviceId: "device-1",
    connectionName: "adopted",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  runtime.processServicesStarted = true;
  setActiveRuntime(runtime);
  let recovered = false;
  try {
    await startConnectedListenerRuntime(
      runtime,
      transport,
      options,
      async () => {},
      {
        startHeartbeat: false,
        startCronScheduler: false,
        emitInitialState: false,
        recoverRecordedWork: async (owner) => {
          expect(owner).toBe(runtime);
          recovered = true;
        },
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(recovered).toBe(true);
  } finally {
    stopRuntime(runtime, true);
    setActiveRuntime(null);
  }
});

test("protocol initialization completes without publishing ingress readiness", async () => {
  const runtime = createRuntime();
  getOrCreateScopedRuntime(runtime, "agent-remote", "conversation-remote");
  const sent: string[] = [];
  const transport = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string) => sent.push(data),
    removeAllListeners: () => {},
    close: () => {},
  } as unknown as ListenerTransport;
  const onConnected = mock(() => {});
  const onConnectionReady = mock(() => {});
  const options: StartListenerOptions = {
    connectionId: "remote-sync",
    wsUrl: "ws://test",
    deviceId: "device-remote",
    connectionName: "remote",
    onConnected,
    onConnectionReady,
    onDisconnected: () => {},
    onError: () => {},
  };
  const connection = openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  let releaseSync!: () => void;
  const syncBlocked = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  setActiveRuntime(runtime);

  try {
    const startup = completeInitialConnectionStartup(
      runtime,
      connection,
      transport,
      options,
      { refreshGitContext: async () => syncBlocked },
    );
    await Promise.resolve();
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onConnectionReady).not.toHaveBeenCalled();
    expect(connection.initialized).toBe(false);

    releaseSync();
    expect(await startup).toBe(true);
    expect(connection.initialized).toBe(true);
    expect(onConnectionReady).not.toHaveBeenCalled();
    expect(sent.length).toBeGreaterThan(0);
  } finally {
    releaseSync();
    stopRuntime(runtime, true);
    setActiveRuntime(null);
  }
});

test("cached local state is ready while a Git refresh fails", async () => {
  const runtime = createRuntime();
  getOrCreateScopedRuntime(runtime, "agent-local", "conversation-local");
  const transport = new MockTransport();
  const onConnected = mock(() => {});
  const onConnectionReady = mock(() => {});
  const options: StartListenerOptions = {
    connectionId: "local-sync",
    wsUrl: "local://test",
    deviceId: "device-local",
    connectionName: "local",
    onConnected,
    onConnectionReady,
    onDisconnected: () => {},
    onError: () => {},
  };
  const connection = openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  setActiveRuntime(runtime);

  try {
    await expect(
      completeInitialConnectionStartup(
        runtime,
        connection,
        transport,
        options,
        {
          refreshGitContext: async () => {
            throw new Error("sync failed");
          },
        },
      ),
    ).resolves.toBe(true);
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onConnectionReady).not.toHaveBeenCalled();
    expect(connection.initialized).toBe(true);
  } finally {
    stopRuntime(runtime, true);
    setActiveRuntime(null);
  }
});

test("an unsubscribed app-server connection receives no existing runtime state", async () => {
  const runtime = createRuntime();
  const transport = new MockTransport();
  const options: StartListenerOptions = {
    connectionId: "new-client",
    wsUrl: "local://app-server",
    deviceId: "test-device",
    connectionName: "new-client",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  getOrCreateScopedRuntime(runtime, "private-agent", "private-conversation");
  openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  runtime.processServicesStarted = true;
  setActiveRuntime(runtime);

  try {
    await startConnectedListenerRuntime(
      runtime,
      transport,
      options,
      async () => {},
      {
        startHeartbeat: false,
        startCronScheduler: false,
        emitInitialState: false,
      },
    );
    expect(transport.sent).toEqual([]);
  } finally {
    stopRuntime(runtime, true);
    setActiveRuntime(null);
  }
});

test("replays state without waiting for Git and sends fresh device status afterward", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const transport = new MockTransport();
  const connectionId = "cloud-relay";
  const options: StartListenerOptions = {
    connectionId,
    wsUrl: "local://cloud-relay",
    deviceId: "test-device",
    connectionName: "cloud-relay",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime: listener,
    connectionId,
    writer: transport,
    options,
  });
  markListenerConnectionInitialized(listener, connectionId);

  let releaseGit!: () => void;
  const gitReady = new Promise<void>((resolve) => {
    releaseGit = resolve;
  });
  const gitContext = { branch: "feature", recent_branches: ["main"] };
  const readGitContext = spyOn(deviceGitContextCache, "read").mockReturnValue(
    null,
  );
  const refreshGitContext = async (): Promise<void> => {
    await gitReady;
    readGitContext.mockReturnValue(gitContext);
  };

  const replay = replaySubscribedConnectionState(
    listener,
    transport,
    runtime,
    { agent_id: "agent-1", conversation_id: "conv-1" },
    { forceDeviceStatus: true, refreshGitContext },
  );
  try {
    const replayCompleted = await Promise.race([
      replay.then(() => true),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
    ]);
    expect(replayCompleted).toBe(true);
    expect(transport.sent.map((payload) => JSON.parse(payload).type)).toEqual([
      "update_device_status",
      "update_loop_status",
      "update_queue",
      "update_subagent_state",
    ]);
    expect(
      JSON.parse(transport.sent[0] as string).device_status.git_context,
    ).toBeNull();
    releaseGit();
    await new Promise((resolve) => setImmediate(resolve));
    const followUp = JSON.parse(transport.sent.at(-1) as string);
    expect(followUp.type).toBe("update_device_status");
    expect(followUp.device_status.git_context).toEqual(gitContext);
    expect(transport.sent).toHaveLength(5);

    transport.sent.length = 0;
    await replaySubscribedConnectionState(
      listener,
      transport,
      runtime,
      { agent_id: "agent-1", conversation_id: "conv-1" },
      { forceDeviceStatus: true, refreshGitContext },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.sent).toHaveLength(4);
  } finally {
    releaseGit();
    readGitContext.mockRestore();
    stopRuntime(listener, true);
  }
});

test("a blocked initial Git refresh cannot emit into a same-ID replacement", async () => {
  const listener = createRuntime();
  getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const staleTransport = new MockTransport();
  const replacementTransport = new MockTransport();
  const connectionId = "cloud-relay";
  const options: StartListenerOptions = {
    connectionId,
    wsUrl: "local://cloud-relay",
    deviceId: "test-device",
    connectionName: "cloud-relay",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  const staleConnection = openListenerConnection({
    runtime: listener,
    connectionId,
    writer: staleTransport,
    options,
  });

  let releaseGit!: () => void;
  const gitReady = new Promise<void>((resolve) => {
    releaseGit = resolve;
  });
  const initialState = emitInitialConnectionState(
    listener,
    staleConnection,
    staleTransport,
    { refreshGitContext: async () => gitReady },
  );
  await Promise.resolve();

  closeListenerConnection(listener, connectionId);
  const replacement = openListenerConnection({
    runtime: listener,
    connectionId,
    writer: replacementTransport,
    options,
  });
  markListenerConnectionInitialized(listener, connectionId, replacement);
  releaseGit();

  expect(await initialState).toBe(true);
  expect(staleTransport.sent.map((p) => JSON.parse(p).type)).toEqual([
    "update_device_status",
    "update_loop_status",
  ]);
  expect(replacementTransport.sent).toEqual([]);
});

test("keeps attached App Server connections from bypassing the startup barrier", async () => {
  const runtime = createRuntime();
  const transport = new MockTransport();
  const appServerTransport = new MockTransport();
  const appServerOptions: StartListenerOptions = {
    connectionId: "app-server",
    wsUrl: "local://app-server",
    deviceId: "test-device",
    connectionName: "app-server",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  let releaseGateway!: () => void;
  let gatewayStarted!: () => void;
  const gatewayReady = new Promise<void>((resolve) => {
    releaseGateway = resolve;
  });
  const gatewayStarting = new Promise<void>((resolve) => {
    gatewayStarted = resolve;
  });
  const options: StartListenerOptions = {
    connectionId: "local-listener",
    wsUrl: "local://listener",
    deviceId: "test-device",
    connectionName: "local-listener",
    onConnected: async () => {
      await startConnectedListenerRuntime(
        runtime,
        appServerTransport,
        appServerOptions,
        async () => {},
        {
          startHeartbeat: false,
          startCronScheduler: false,
          startProcessServices: false,
        },
      );
      gatewayStarted();
      await gatewayReady;
    },
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  openListenerConnection({
    runtime,
    connectionId: appServerOptions.connectionId,
    writer: appServerTransport,
    options: appServerOptions,
  });
  setActiveRuntime(runtime);

  try {
    const start = startConnectedListenerRuntime(
      runtime,
      transport,
      options,
      async () => {},
      {
        startHeartbeat: false,
        startCronScheduler: false,
        updateReconnectState: true,
      },
    );
    await gatewayStarting;

    expect(runtime.hasSuccessfulConnection).toBe(false);
    expect(runtime.processServicesStarted).toBe(false);

    releaseGateway();
    await start;
    expect(runtime.hasSuccessfulConnection).toBe(true);
    expect(runtime.processServicesStarted).toBe(true);
  } finally {
    releaseGateway();
    stopRuntime(runtime, true);
    setActiveRuntime(null);
  }
});
