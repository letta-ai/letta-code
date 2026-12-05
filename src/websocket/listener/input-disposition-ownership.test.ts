import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  createAcceptedInputDispositionLedger,
  dispositionKey,
  getInputDisposition,
  inputDispositionPersistentPath,
  loadDurableQueuedInputs,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
  ordinaryInputIdentity,
  rememberInputDisposition,
} from "./input-disposition";
import {
  attachTerminalConsumerToLiveAcceptedInput,
  hasLiveAcceptedInputOwner,
  hasLiveAcceptedInputOwnerWithOriginatorRetirement,
} from "./input-disposition-ownership";
import { completeInputReplay } from "./input-terminal-journal";
import { createRuntime } from "./lifecycle";
import type { IncomingMessage } from "./types";

function durableIncoming(clientMessageId: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-durable",
    conversationId: "conversation-durable",
    messages: [
      {
        role: "user",
        content: clientMessageId,
        client_message_id: clientMessageId,
      },
    ],
  };
}

test("durable input ledgers are isolated by backend URL", () => {
  const cloud = inputDispositionPersistentPath("https://api.letta.com");
  const local = inputDispositionPersistentPath("http://localhost:8283");
  expect(cloud).not.toBe(local);
  expect(cloud.endsWith("input-dispositions-v2.json")).toBe(true);
  expect(local.endsWith("input-dispositions-v2.json")).toBe(true);
});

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

test("terminal completion cannot retire another queued input through correlation", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-foreign-"));
  try {
    const runtime = persistentRuntime(join(root, "state.json"));
    const queued = ordinaryInputIdentity("cm-queued-a");
    const started = ordinaryInputIdentity("cm-started-b");
    if (!queued || !started) throw new Error("expected stable identities");
    expect(
      rememberInputDisposition(runtime, queued, "queued", {
        incoming: durableIncoming("cm-queued-a"),
      }),
    ).toBe(true);
    expect(
      rememberInputDisposition(runtime, started, "started", {
        incoming: {
          ...durableIncoming("cm-started-b"),
          messages: [
            {
              role: "user",
              content: "B references A as a secondary correlation only",
              client_message_id: "cm-started-b",
            },
            {
              role: "user",
              content: "secondary",
              client_message_id: "cm-queued-a",
            },
          ],
        },
      }),
    ).toBe(true);

    expect(completeInputReplay(runtime, [started, queued])).toBe(false);
    expect(loadDurableQueuedInputs(runtime.listener)).toHaveLength(2);
    expect(completeInputReplay(runtime, [started])).toBe(true);
    expect(loadDurableQueuedInputs(runtime.listener)).toEqual([
      expect.objectContaining({ identity: queued }),
    ]);
    expect(getInputDisposition(runtime, queued)).toBe("queued");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("originator retirement proof: pre-owner-id records fail closed (evil-shub round 5 P2)", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );

  const newFormatId = ordinaryInputIdentity("new-format");
  expect(
    rememberInputDisposition(runtime, newFormatId, "started", {
      incoming: {
        ...durableIncoming("new-format"),
        mcpOriginatorSuperRunId: "run-new",
      },
    }),
  ).toBe(true);
  expect(hasLiveAcceptedInputOwner(runtime, newFormatId)).toBe(true);
  expect(
    hasLiveAcceptedInputOwnerWithOriginatorRetirement(runtime, newFormatId),
  ).toBe(true);

  const oldFormatId = ordinaryInputIdentity("old-format");
  expect(
    rememberInputDisposition(runtime, oldFormatId, "started", {
      incoming: durableIncoming("old-format"),
    }),
  ).toBe(true);
  expect(hasLiveAcceptedInputOwner(runtime, oldFormatId)).toBe(true);
  expect(
    hasLiveAcceptedInputOwnerWithOriginatorRetirement(runtime, oldFormatId),
  ).toBe(false);

  const unknownId = ordinaryInputIdentity("unknown");
  expect(
    hasLiveAcceptedInputOwnerWithOriginatorRetirement(runtime, unknownId),
  ).toBe(false);
});

test("a live duplicate durably attaches its recovery terminal consumer", () => {
  const root = mkdtempSync(join(tmpdir(), "letta-disposition-consumer-"));
  try {
    const persistentPath = join(root, "state.json");
    const runtime = persistentRuntime(persistentPath);
    const identity = ordinaryInputIdentity("live-duplicate");
    expect(
      rememberInputDisposition(runtime, identity, "started", {
        incoming: {
          ...durableIncoming("live-duplicate"),
          terminalConsumerIds: ["slack:original"],
        },
      }),
    ).toBe(true);
    expect(
      attachTerminalConsumerToLiveAcceptedInput(
        runtime,
        identity,
        "slack:recovery",
      ),
    ).toBe(true);
    expect(
      loadDurableQueuedInputs(runtime.listener)[0]?.incoming
        .terminalConsumerIds,
    ).toEqual(["slack:original", "slack:recovery"]);
    const restartedRuntime = persistentRuntime(persistentPath);
    expect(
      loadDurableQueuedInputs(restartedRuntime.listener)[0]?.incoming
        .terminalConsumerIds,
    ).toEqual(["slack:original", "slack:recovery"]);

    completeInputReplay(runtime, identity ? [identity] : []);
    expect(
      attachTerminalConsumerToLiveAcceptedInput(
        runtime,
        identity,
        "slack:too-late",
      ),
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicate consumer attachment preserves the durable input size bound", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-durable",
    "conversation-durable",
  );
  const identity = ordinaryInputIdentity("near-size-limit");
  expect(
    rememberInputDisposition(runtime, identity, "started", {
      incoming: durableIncoming("near-size-limit"),
    }),
  ).toBe(true);
  if (!identity) throw new Error("expected stable identity");
  const entry = listener.acceptedInputDispositionLedger.entries.get(
    dispositionKey(runtime.key, identity),
  );
  const queued = entry?.queuedInput;
  const message = queued?.incoming.messages[0];
  if (!queued || !message || !("content" in message)) {
    throw new Error("expected durable queued message");
  }
  const currentSize = Buffer.byteLength(JSON.stringify(queued));
  message.content = `${message.content}${"x".repeat(
    MAX_DURABLE_QUEUED_INPUT_BYTES - currentSize - 64,
  )}`;
  expect(Buffer.byteLength(JSON.stringify(queued))).toBeLessThanOrEqual(
    MAX_DURABLE_QUEUED_INPUT_BYTES,
  );

  expect(
    attachTerminalConsumerToLiveAcceptedInput(
      runtime,
      identity,
      "c".repeat(256),
    ),
  ).toBe(false);
  expect(queued.incoming.terminalConsumerIds).toBeUndefined();
});

test("duplicate consumer attachment stays bounded by consumer count", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-durable",
    "conversation-durable",
  );
  const identity = ordinaryInputIdentity("consumer-count-limit");
  expect(
    rememberInputDisposition(runtime, identity, "started", {
      incoming: {
        ...durableIncoming("consumer-count-limit"),
        terminalConsumerIds: Array.from(
          { length: 64 },
          (_, index) => `consumer-${index}`,
        ),
      },
    }),
  ).toBe(true);
  expect(
    attachTerminalConsumerToLiveAcceptedInput(
      runtime,
      identity,
      "consumer-overflow",
    ),
  ).toBe(false);
});
