import { expect, test } from "bun:test";
import WebSocket from "ws";
import { openListenerConnection } from "@/websocket/listener/connection";
import { createRuntime, stopRuntime } from "@/websocket/listener/lifecycle";
import { setActiveRuntime } from "@/websocket/listener/runtime";
import {
  applyGatewayLifecycleReadiness,
  completeListenerConnectionStartup,
  createListenerReadinessController,
} from "./listener-readiness";

test("slow or failed gateway startup does not block Cloud readiness", async () => {
  const runtime = createRuntime();
  setActiveRuntime(runtime);
  const transitions: boolean[] = [];
  const readiness = createListenerReadinessController(
    true,
    (ready) => transitions.push(ready),
    () => {},
  );
  const writer = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: () => {},
    removeAllListeners: () => {},
    close: () => {},
  } as never;
  const options = {
    connectionId: "channel-startup",
    wsUrl: "ws://test",
    deviceId: "device",
    connectionName: "connection",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  const connection = openListenerConnection({
    runtime,
    connectionId: options.connectionId,
    writer,
    options,
  });
  connection.initialized = true;
  connection.ingressReady = true;
  let releaseGateway!: () => void;
  const gatewayStarted = new Promise<void>((resolve) => {
    releaseGateway = resolve;
  });

  const startup = completeListenerConnectionStartup(
    connection,
    readiness,
    async () => {
      expect(connection.initialized).toBe(true);
      expect(connection.ingressReady).toBe(true);
      await gatewayStarted;
      readiness.setGatewayReady(true);
    },
  );
  expect(await startup).toBe(true);
  expect(readiness.getState()).toEqual({
    cloudReady: true,
    gatewayReady: false,
    ready: false,
  });
  expect(transitions).toEqual([]);
  releaseGateway();
  await Promise.resolve();
  expect(transitions).toEqual([true]);

  const failure = new Error("gateway failed");
  let reportFailure!: (error: unknown) => void;
  const reported = new Promise<unknown>((resolve) => {
    reportFailure = resolve;
  });
  expect(
    await completeListenerConnectionStartup(
      connection,
      readiness,
      () => {
        throw failure;
      },
      reportFailure,
    ),
  ).toBe(true);
  expect(await reported).toBe(failure);

  stopRuntime(runtime, true);
  setActiveRuntime(null);
});

test("gateway readiness cannot overwrite a Cloud disconnect", () => {
  const transitions: boolean[] = [];
  const readiness = createListenerReadinessController(
    true,
    (ready) => transitions.push(ready),
    () => {},
  );

  readiness.completeCloudStartup(readiness.captureCloudEpoch());
  readiness.setGatewayReady(true);
  expect(readiness.getState().ready).toBe(true);

  readiness.setCloudReconnecting();
  readiness.setGatewayReady(false);
  readiness.setGatewayReady(true);

  expect(readiness.getState()).toEqual({
    cloudReady: false,
    gatewayReady: true,
    ready: false,
  });
  expect(transitions).toEqual([true, false]);
});

test("Cloud readiness cannot overwrite a gateway restart", () => {
  const transitions: boolean[] = [];
  const readiness = createListenerReadinessController(
    true,
    (ready) => transitions.push(ready),
    () => {},
  );

  readiness.setGatewayReady(true);
  readiness.completeCloudStartup(readiness.captureCloudEpoch());
  expect(readiness.getState().ready).toBe(true);

  readiness.setGatewayReady(false);
  readiness.setCloudReconnecting();
  readiness.completeCloudStartup(readiness.captureCloudEpoch());

  expect(readiness.getState()).toEqual({
    cloudReady: true,
    gatewayReady: false,
    ready: false,
  });
  expect(transitions).toEqual([true, false]);
});

test("terminal gateway loss stays unhealthy across a later Cloud update until restart_ready", () => {
  const transitions: boolean[] = [];
  const readiness = createListenerReadinessController(
    true,
    (ready) => transitions.push(ready),
    () => {},
  );

  readiness.setGatewayReady(true);
  readiness.completeCloudStartup(readiness.captureCloudEpoch());
  expect(readiness.getState().ready).toBe(true);

  applyGatewayLifecycleReadiness(readiness, { kind: "exit" });
  applyGatewayLifecycleReadiness(readiness, { kind: "restart_exhausted" });
  readiness.setCloudReconnecting();
  readiness.completeCloudStartup(readiness.captureCloudEpoch());

  expect(readiness.getState()).toEqual({
    cloudReady: true,
    gatewayReady: false,
    ready: false,
  });
  expect(transitions).toEqual([true, false]);

  applyGatewayLifecycleReadiness(readiness, { kind: "restart_ready" });
  expect(readiness.getState().ready).toBe(true);
  expect(transitions).toEqual([true, false, true]);
});
