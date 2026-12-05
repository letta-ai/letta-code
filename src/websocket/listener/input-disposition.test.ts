import { afterEach, expect, mock, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import { enqueueInboundUserMessage } from "./inbound-queue";
import {
  commitInputDisposition,
  createAcceptedInputDispositionLedger,
  forgetQueuedInputDisposition,
  getInputDisposition,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  ordinaryInputIdentity,
  rememberInputDisposition,
  reserveInputDisposition,
} from "./input-disposition";
import { seedLegacyAuthorityQuarantine } from "./input-disposition.test-helpers";
import { rollbackInputDisposition } from "./input-disposition-rollback";
import { completeInputReplay } from "./input-terminal-journal";
import { createRuntime } from "./lifecycle";
import { consumeQueuedTurn } from "./queue";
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
  seedLegacyAuthorityQuarantine(listener, first);
  expect(listener.acceptedInputDispositionLedger.quarantinedCount).toBe(1);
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
    MAX_ACCEPTED_INPUT_DISPOSITIONS + 1,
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

function durableIncoming(clientMessageId: string): IncomingMessage {
  return {
    ...incoming(clientMessageId),
    agentId: "agent-durable",
    conversationId: "conversation-durable",
  };
}

function persistentRuntime(path: string) {
  const listener = createRuntime();
  listener.acceptedInputDispositionLedger =
    createAcceptedInputDispositionLedger({ persistentPath: path });
  return getOrCreateScopedRuntime(
    listener,
    "agent-durable",
    "conversation-durable",
  );
}

test("filesystem reservation serializes racers and rollback never strands retry", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-race-"));
  try {
    const path = join(root, "state.json");
    const first = persistentRuntime(path);
    const second = persistentRuntime(path);
    const identity = ordinaryInputIdentity("cm-race");
    const winner = reserveInputDisposition(first, identity);
    expect(winner.kind).toBe("reserved");
    expect(reserveInputDisposition(second, identity)).toEqual({ kind: "full" });
    if (winner.kind !== "reserved") throw new Error("expected reservation");
    rollbackInputDisposition(first, winner.reservation);
    expect(reserveInputDisposition(second, identity).kind).toBe("reserved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reservation owned by a crashed process is reclaimed immediately", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-crash-"));
  try {
    const path = join(root, "state.json");
    const runtime = persistentRuntime(path);
    const identity = ordinaryInputIdentity("cm-crashed-reservation");
    expect(reserveInputDisposition(runtime, identity).kind).toBe("reserved");
    const store = JSON.parse(readFileSync(path, "utf8")) as {
      reservations: Record<
        string,
        { pid: number; processStart: string | null }
      >;
    };
    for (const reservation of Object.values(store.reservations)) {
      reservation.pid = 2_147_483_647;
      reservation.processStart = "dead";
    }
    writeFileSync(path, JSON.stringify(store), { mode: 0o600 });
    expect(
      reserveInputDisposition(persistentRuntime(path), identity).kind,
    ).toBe("reserved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("commit-before-enqueue restores complete queued execution context once", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-restore-"));
  try {
    const path = join(root, "state.json");
    const first = persistentRuntime(path);
    const queuedIncoming = {
      ...durableIncoming("cm-restored"),
      clientPreferences: { toolset: { include: ["Read"] } },
    };
    const admission = reserveInputDisposition(
      first,
      ordinaryInputIdentity("cm-restored"),
    );
    if (admission.kind !== "reserved") throw new Error("expected reservation");
    expect(
      commitInputDisposition(first, admission.reservation, "queued", {
        incoming: queuedIncoming,
        actingUserId: "user-1",
      }),
    ).toBe(true);

    const restarted = persistentRuntime(path);
    expect(restoreDurableQueuedInputs(restarted.listener)).toBe(1);
    expect(restoreDurableQueuedInputs(restarted.listener)).toBe(0);
    expect(restarted.queueRuntime.length).toBe(1);
    const item = restarted.queueRuntime.peek()[0];
    expect(item?.clientMessageId).toBe("cm-restored");
    expect(item?.actingUserId).toBe("user-1");
    expect(
      item && restarted.queuedMessagesByItemId.get(item.id)?.clientPreferences,
    ).toEqual({ toolset: { include: ["Read"] } });
    expect(
      reserveInputDisposition(restarted, ordinaryInputIdentity("cm-restored")),
    ).toEqual({ kind: "duplicate", disposition: "queued" });
    expect(restarted.queueRuntime.length).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("graceful restore never duplicates an already enqueued durable item", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-graceful-"));
  try {
    const path = join(root, "state.json");
    const runtime = persistentRuntime(path);
    const queuedIncoming = durableIncoming("cm-graceful");
    const admission = reserveInputDisposition(
      runtime,
      ordinaryInputIdentity("cm-graceful"),
    );
    if (admission.kind !== "reserved") throw new Error("expected reservation");
    expect(
      commitInputDisposition(runtime, admission.reservation, "queued", {
        incoming: queuedIncoming,
      }),
    ).toBe(true);
    expect(enqueueInboundUserMessage(runtime, queuedIncoming)).toBe(true);
    expect(restoreDurableQueuedInputs(runtime.listener)).toBe(0);
    expect(runtime.queueRuntime.length).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dequeue handoff retains replay payload with its started tombstone", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-handoff-"));
  try {
    const path = join(root, "state.json");
    const first = persistentRuntime(path);
    const identity = ordinaryInputIdentity("cm-handoff");
    const admission = reserveInputDisposition(first, identity);
    if (admission.kind !== "reserved") throw new Error("expected reservation");
    expect(
      commitInputDisposition(first, admission.reservation, "queued", {
        incoming: durableIncoming("cm-handoff"),
      }),
    ).toBe(true);
    expect(restoreDurableQueuedInputs(first.listener)).toBe(1);
    expect(consumeQueuedTurn(first)).not.toBeNull();

    const restarted = persistentRuntime(path);
    expect(restoreDurableQueuedInputs(restarted.listener)).toBe(1);
    expect(restoreDurableQueuedInputs(restarted.listener)).toBe(0);
    expect(getInputDisposition(restarted, identity)).toBe("started");
    expect(restarted.queueRuntime.length).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("payload retirement failure is reported instead of claiming durable completion", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-strip-failure-"));
  try {
    const path = join(root, "state.json");
    const runtime = persistentRuntime(path);
    const identity = ordinaryInputIdentity("cm-strip-failure");
    const admission = reserveInputDisposition(runtime, identity);
    if (admission.kind !== "reserved") throw new Error("expected reservation");
    expect(
      commitInputDisposition(runtime, admission.reservation, "started", {
        incoming: durableIncoming("cm-strip-failure"),
      }),
    ).toBe(true);
    writeFileSync(path, "{corrupt", { mode: 0o600 });
    expect(completeInputReplay(runtime, identity ? [identity] : [])).toBe(
      false,
    );
    expect(readFileSync(path, "utf8")).toBe("{corrupt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("corrupt durable store fails closed and is never overwritten", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-corrupt-store-"));
  try {
    const path = join(root, "state.json");
    writeFileSync(path, "{corrupt", { mode: 0o600 });
    const runtime = persistentRuntime(path);
    expect(
      reserveInputDisposition(runtime, ordinaryInputIdentity("cm-corrupt")),
    ).toEqual({
      kind: "full",
      reason: expect.stringContaining("Input ledger unavailable: "),
    });
    expect(() => restoreDurableQueuedInputs(runtime.listener)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{corrupt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durability failure rejects admission without an in-memory tombstone", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-failure-"));
  try {
    const directoryAsStore = join(root, "not-a-file");
    const runtime = persistentRuntime(directoryAsStore);
    mkdirSync(directoryAsStore);
    expect(
      reserveInputDisposition(runtime, ordinaryInputIdentity("cm-failure")),
    ).toEqual({ kind: "full", reason: expect.stringContaining("EISDIR") });
    expect(runtime.listener.acceptedInputDispositionLedger.entries.size).toBe(
      0,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
