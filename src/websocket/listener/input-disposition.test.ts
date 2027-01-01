import { afterEach, expect, mock, test } from "bun:test";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import {
  forgetQueuedInputDisposition,
  getInputDisposition,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  ordinaryInputIdentity,
  rememberInputDisposition,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import { getConversationRuntime, setActiveRuntime } from "./runtime";
import type { IncomingMessage, StartListenerOptions } from "./types";

const options: StartListenerOptions = {
  connectionId: "test-connection",
  wsUrl: "local://test",
  deviceId: "device",
  connectionName: "test",
  onConnected: () => {},
  onDisconnected: () => {},
  onError: () => {},
};

function incoming(clientMessageId: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-1",
    conversationId: "conversation-1",
    messages: [
      {
        role: "user",
        content: clientMessageId,
        client_message_id: clientMessageId,
      },
    ],
  };
}

afterEach(() => setActiveRuntime(null));

test("completed input replay survives idle runtime eviction", async () => {
  const listener = createRuntime();
  setActiveRuntime(listener);
  const firstRuntime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const processQueuedTurn = mock(async () => {
    firstRuntime.dequeuedInputIdentitiesByBatchId.clear();
    firstRuntime.dequeuedClientMessageIdsByBatchId.clear();
  });
  const acknowledgements: Array<{
    accepted: boolean;
    disposition?: "started" | "queued";
    duplicate?: boolean;
    mayRecreateOwner?: () => boolean;
  }> = [];

  dispatchInboundMessageWhenReady({
    listener,
    runtime: firstRuntime,
    incoming: incoming("cm-stable"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn,
    processIncomingMessage: async () => {},
    trackListenerError: () => {},
    onInputAccepted: (ack) => acknowledgements.push(ack),
  });
  await firstRuntime.messageQueue;
  await firstRuntime.messageQueue;
  expect(
    getConversationRuntime(listener, "agent-1", "conversation-1"),
  ).toBeNull();

  const replacementRuntime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  dispatchInboundMessageWhenReady({
    listener,
    runtime: replacementRuntime,
    incoming: incoming("cm-stable"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn,
    processIncomingMessage: async () => {},
    trackListenerError: () => {},
    onInputAccepted: (ack) => acknowledgements.push(ack),
  });
  await replacementRuntime.messageQueue;

  expect(processQueuedTurn).toHaveBeenCalledTimes(1);
  expect(acknowledgements).toEqual([
    { accepted: true, disposition: "queued" },
    {
      accepted: true,
      disposition: "started",
      duplicate: true,
      mayRecreateOwner: expect.any(Function),
    },
  ]);
});

test("per-scope capacity rejects before execution without dropping a tombstone", async () => {
  const listener = createRuntime();
  setActiveRuntime(listener);
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const otherRuntime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-2",
  );
  expect(
    rememberInputDisposition(
      runtime,
      ordinaryInputIdentity("same-id"),
      "started",
    ),
  ).toBe(true);
  expect(
    getInputDisposition(otherRuntime, ordinaryInputIdentity("same-id")),
  ).toBeUndefined();
  for (
    let index = 1;
    index < MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE;
    index += 1
  ) {
    expect(
      rememberInputDisposition(
        runtime,
        ordinaryInputIdentity(`bounded-${index}`),
        "started",
      ),
    ).toBe(true);
  }

  const processIncomingMessage = mock(async () => {});
  const acknowledgements: boolean[] = [];
  dispatchInboundMessageWhenReady({
    listener,
    runtime,
    incoming: incoming("excess"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn: async () => {},
    processIncomingMessage,
    trackListenerError: () => {},
    onInputAccepted: ({ accepted }) => acknowledgements.push(accepted),
  });
  await runtime.messageQueue;

  expect(processIncomingMessage).not.toHaveBeenCalled();
  expect(runtime.queueRuntime.length).toBe(0);
  expect(acknowledgements).toEqual([false]);
  expect(getInputDisposition(runtime, ordinaryInputIdentity("same-id"))).toBe(
    "started",
  );
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(
    MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  );
});

test("global capacity rejects excess work without evicting prior scopes", async () => {
  const listener = createRuntime();
  const first = getOrCreateScopedRuntime(listener, "agent-0", "conversation-0");
  const scopeCount =
    MAX_ACCEPTED_INPUT_DISPOSITIONS / MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE;
  for (let scope = 0; scope < scopeCount; scope += 1) {
    const runtime = getOrCreateScopedRuntime(
      listener,
      `agent-${scope}`,
      `conversation-${scope}`,
    );
    for (
      let index = 0;
      index < MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE;
      index += 1
    ) {
      expect(
        rememberInputDisposition(
          runtime,
          ordinaryInputIdentity(`id-${index}`),
          "started",
        ),
      ).toBe(true);
    }
  }
  const excess = getOrCreateScopedRuntime(
    listener,
    "agent-excess",
    "conversation-excess",
  );

  setActiveRuntime(listener);
  const processIncomingMessage = mock(async () => {});
  const acknowledgements: boolean[] = [];
  dispatchInboundMessageWhenReady({
    listener,
    runtime: excess,
    incoming: incoming("excess"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn: async () => {},
    processIncomingMessage,
    trackListenerError: () => {},
    onInputAccepted: ({ accepted }) => acknowledgements.push(accepted),
  });
  await excess.messageQueue;

  expect(processIncomingMessage).not.toHaveBeenCalled();
  expect(excess.queueRuntime.length).toBe(0);
  expect(acknowledgements).toEqual([false]);
  expect(getInputDisposition(first, ordinaryInputIdentity("id-0"))).toBe(
    "started",
  );
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(
    MAX_ACCEPTED_INPUT_DISPOSITIONS,
  );
});

test("discard churn keeps stale expiry records bounded", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  for (let index = 0; index < 10_000; index += 1) {
    const clientMessageId = `discarded-${index}`;
    expect(
      rememberInputDisposition(
        runtime,
        ordinaryInputIdentity(clientMessageId),
        "queued",
      ),
    ).toBe(true);
    forgetQueuedInputDisposition(
      runtime,
      ordinaryInputIdentity(clientMessageId),
    );
  }
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(0);
  expect(listener.acceptedInputDispositionLedger.scopeCounts.size).toBe(0);
  expect(
    listener.acceptedInputDispositionLedger.expiryQueue.length,
  ).toBeLessThanOrEqual(1024);
});
