import { afterEach, describe, expect, mock, test } from "bun:test";
import type WebSocket from "ws";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { setActiveRuntime } from "./runtime";
import {
  MAX_PENDING_STARTUP_FRAME_BYTES,
  MAX_PENDING_STARTUP_FRAMES,
  StartupFrameBuffer,
} from "./startup-frame-buffer";
import {
  activateStartupIngress,
  claimRequestlessStartupFrameHandoff,
  handoffRequestlessStartupFrames,
  poisonCurrentStartupIngressOwner,
} from "./startup-ingress";
import { reserveStartupIngressOwner } from "./startup-lineage";
import type { IncomingMessage, StartListenerOptions } from "./types";

afterEach(() => setActiveRuntime(null));

describe("startup frame buffering", () => {
  test("drains arrivals accepted during startup in strict FIFO order", async () => {
    const buffer = new StartupFrameBuffer();
    const handled: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handle = async (frame: import("ws").RawData): Promise<void> => {
      handled.push(frame.toString());
      if (frame.toString() === "first") await firstBlocked;
    };
    buffer.accept(Buffer.from("first"), handle);
    buffer.accept(Buffer.from("second"), handle);
    const activation = buffer.drainToLive(handle, () => true);
    await Promise.resolve();
    buffer.accept(Buffer.from("third"), handle);
    expect(handled).toEqual(["first"]);
    expect(buffer.phase).toBe("live");

    releaseFirst();
    await expect(activation).resolves.toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(handled).toEqual(["first", "second", "third"]);
    expect(buffer.phase).toBe("live");
  });

  test("hands requestless input only to its explicit replacement lineage", async () => {
    const runtime = createRuntime();
    const socket = {
      kind: "local" as const,
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    };
    const optionsFor = (
      connectionId: string,
      connectionIdCanResume = true,
    ): StartListenerOptions => ({
      connectionId,
      wsUrl: "local://test",
      deviceId: "device",
      connectionName: "test",
      connectionIdCanResume,
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    });
    const staleConnection = openListenerConnection({
      runtime,
      connectionId: "connection-a",
      writer: socket,
      options: optionsFor("connection-a"),
    });
    const legacyFrame = Buffer.from(
      JSON.stringify({
        type: "message",
        agentId: "agent-1",
        conversationId: "conversation-1",
        messages: [{ role: "user", content: "legacy pre-ready" }],
      }),
    );
    const requestlessV2Frame = Buffer.from(
      JSON.stringify({
        type: "input",
        runtime: {
          agent_id: "agent-1",
          conversation_id: "conversation-1",
        },
        payload: {
          kind: "create_message",
          messages: [{ role: "user", content: "v2 pre-ready" }],
        },
      }),
    );
    const ackCapableFrame = Buffer.from(
      JSON.stringify({
        type: "input",
        request_id: "request-a",
        runtime: {
          agent_id: "agent-1",
          conversation_id: "conversation-1",
        },
        payload: {
          kind: "create_message",
          messages: [{ role: "user", content: "must fail closed" }],
        },
      }),
    );
    const staleBuffer = new StartupFrameBuffer();
    for (const frame of [legacyFrame, requestlessV2Frame, ackCapableFrame]) {
      staleBuffer.accept(frame, async () => {
        throw new Error("stale connection processed input");
      });
    }
    handoffRequestlessStartupFrames(
      runtime,
      staleConnection.startupOwner,
      staleBuffer,
    );
    staleBuffer.abort();
    closeListenerConnection(runtime, staleConnection.id);

    for (const connectionId of ["connection-b", "connection-c"]) {
      const unrelated = openListenerConnection({
        runtime,
        connectionId,
        writer: socket,
        options: optionsFor(connectionId, false),
      });
      expect(
        claimRequestlessStartupFrameHandoff(runtime, unrelated.startupOwner)
          .handoff,
      ).toEqual({ kind: "frames", frames: [], byteLength: 0 });
      closeListenerConnection(runtime, unrelated.id);
      expect(runtime.startupGenerationByLineage.has(connectionId)).toBe(false);
    }

    const options = optionsFor("connection-a");
    const replacement = openListenerConnection({
      runtime,
      connectionId: options.connectionId,
      writer: socket,
      options,
    });
    markListenerConnectionInitialized(runtime, replacement.id, replacement);
    setActiveRuntime(runtime);
    const executeTurn = mock(async (_incoming: IncomingMessage) => {});
    const executeQueuedTurn = mock(async (_incoming: IncomingMessage) => {});
    const dispatchedRuntime = getOrCreateScopedRuntime(
      runtime,
      "agent-1",
      "conversation-1",
    );
    const handleReplacementMessage = createListenerMessageHandler({
      runtime,
      socket: socket as unknown as WebSocket,
      connectionId: replacement.id,
      opts: options,
      processQueuedTurn: executeQueuedTurn,
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime: () => dispatchedRuntime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend: () => true,
      runDetachedListenerTask: () => {},
      trackListenerError: () => {},
      processIncomingMessage: executeTurn,
    });
    await expect(
      activateStartupIngress(
        new StartupFrameBuffer(),
        handleReplacementMessage,
        () => true,
        () =>
          claimRequestlessStartupFrameHandoff(
            runtime,
            replacement.startupOwner,
          ),
      )(),
    ).resolves.toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    await dispatchedRuntime.messageQueue;

    expect(executeTurn).not.toHaveBeenCalled();
    expect(
      executeQueuedTurn.mock.calls.flatMap(([incoming]) => incoming.messages),
    ).toMatchObject([
      { role: "user", content: "legacy pre-ready" },
      { role: "user", content: "v2 pre-ready" },
    ]);
    expect(
      claimRequestlessStartupFrameHandoff(runtime, replacement.startupOwner)
        .handoff,
    ).toEqual({ kind: "frames", frames: [], byteLength: 0 });
  });

  test.each([
    ["frame_count", () => Buffer.from("frame")],
    ["byte_count", () => Buffer.alloc(MAX_PENDING_STARTUP_FRAME_BYTES + 1)],
  ] as const)(
    "local %s overflow poisons the lineage across close and reconnect",
    async (expectedCapacity, createFrame) => {
      const runtime = createRuntime();
      const options: StartListenerOptions = {
        connectionId: "connection-overflow",
        wsUrl: "local://test",
        deviceId: "device",
        connectionName: "test",
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      };
      const owner = reserveStartupIngressOwner(runtime, options);
      const buffer = new StartupFrameBuffer((capacity) => {
        poisonCurrentStartupIngressOwner(runtime, owner, capacity);
      });

      const pushes =
        expectedCapacity === "frame_count" ? MAX_PENDING_STARTUP_FRAMES + 1 : 1;
      for (let index = 0; index < pushes; index += 1) {
        buffer.accept(createFrame(), async () => {});
      }
      expect(buffer.phase).toBe("terminated");
      expect(
        runtime.pendingStartupFramesByLineage.get(owner.lineageId),
      ).toEqual({ kind: "overflow", capacity: expectedCapacity });

      expect(handoffRequestlessStartupFrames(runtime, owner, buffer)).toBe(
        false,
      );
      buffer.abort();
      const successor = reserveStartupIngressOwner(runtime, options);
      const successorBuffer = new StartupFrameBuffer();
      await expect(
        activateStartupIngress(
          successorBuffer,
          async () => {},
          () => true,
          () => claimRequestlessStartupFrameHandoff(runtime, successor),
        )(),
      ).resolves.toBe(false);
      expect(successorBuffer.phase).toBe("terminated");
    },
  );

  test("a stale local overflow cannot poison its successor generation", () => {
    const runtime = createRuntime();
    const options = {
      connectionId: "connection-overflow",
      replacement: undefined,
      connectionIdCanResume: true,
    };
    const stale = reserveStartupIngressOwner(runtime, options);
    const current = reserveStartupIngressOwner(runtime, options);

    expect(
      poisonCurrentStartupIngressOwner(runtime, stale, "frame_count"),
    ).toBe(false);
    expect(
      claimRequestlessStartupFrameHandoff(runtime, current).handoff,
    ).toEqual({ kind: "frames", frames: [], byteLength: 0 });
  });
});

test("blocked scoped recovery bounds live admission, lets neighbors execute and hands off only undispatched requestless input", async () => {
  const buffer = new StartupFrameBuffer();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const frame = (conversation_id: string, text: string, request_id?: string) =>
    Buffer.from(
      JSON.stringify({
        type: "input",
        request_id,
        runtime: { agent_id: "agent", conversation_id },
        payload: {
          kind: "create_message",
          messages: [{ role: "user", content: text }],
        },
      }),
    );
  const handled: WebSocket.RawData[] = [],
    rejected: WebSocket.RawData[] = [];
  const handle = async (data: WebSocket.RawData) => {
    handled.push(data);
  };
  const first = frame("A", "one");
  const b = frame("B", "healthy", "b");
  buffer.accept(first, handle);
  buffer.accept(b, handle);
  let current = true;
  await buffer.drainToLive(
    handle,
    () => current,
    (scope) => (scope?.conversation_id === "A" ? () => held : undefined),
    (data) => rejected.push(data),
  );
  const next = frame("A", "two");
  buffer.accept(next, handle);
  for (let i = 0; i < MAX_PENDING_STARTUP_FRAMES; i++)
    buffer.accept(frame("A", "message", String(i)), handle);
  const live = frame("B", "live", "b2");
  buffer.accept(live, handle);
  expect(handled).toEqual([b, live]);
  expect(rejected.length).toBeGreaterThan(0);
  expect(buffer.frameCount).toBeLessThan(MAX_PENDING_STARTUP_FRAMES);
  expect(buffer.takeRequestlessInputFrames()).toEqual([first, next]);
  current = false;
  buffer.abort();
  release();
  await held;
  expect(handled).toEqual([b, live]);
  expect(buffer.frameCount).toBe(0);
});

test("a rejected recovery barrier releases the lane and rejects its waiting requests", async () => {
  const buffer = new StartupFrameBuffer();
  const frame = Buffer.from(
    JSON.stringify({
      type: "sync",
      request_id: "sync",
      runtime: { agent_id: "agent", conversation_id: "conv" },
    }),
  );
  const rejected = mock(() => {});
  const handled = mock(async () => {});
  let first = true;
  buffer.accept(frame, handled);
  await buffer.drainToLive(
    handled,
    () => true,
    () => {
      if (!first) return undefined;
      first = false;
      return () => Promise.reject(new Error("failed recovery"));
    },
    rejected,
  );
  expect(rejected).toHaveBeenCalledTimes(1);
  buffer.accept(frame, handled);
  expect(handled).toHaveBeenCalledTimes(1);
  expect(buffer.frameCount).toBe(0);
});
