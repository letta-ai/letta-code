import { describe, expect, test } from "bun:test";
import type { TurnToolSelection } from "@/tools/tool-policy";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { consumeQueuedTurn } from "./queue";
import type { ConversationRuntime, IncomingMessage } from "./types";

function bridgeMessage(text: string, otid: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-1",
    conversationId: "conv-1",
    noCoalesce: true,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text }],
        otid,
        client_message_id: otid,
      },
    ],
  };
}

describe("queue noCoalesce batching", () => {
  test("noCoalesce messages drain as single-item batches with their own OTIDs", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    expect(
      enqueueInboundUserMessage(runtime, bridgeMessage("first", "otid-first")),
    ).toBe(true);
    expect(
      enqueueInboundUserMessage(
        runtime,
        bridgeMessage("second", "otid-second"),
      ),
    ).toBe(true);

    const first = consumeQueuedTurn(runtime);
    expect(first?.dequeuedBatch.items).toHaveLength(1);
    expect(first?.queuedTurn.messages).toHaveLength(1);
    expect(first?.queuedTurn.messages[0]).toMatchObject({
      otid: "otid-first",
    });

    const second = consumeQueuedTurn(runtime);
    expect(second?.dequeuedBatch.items).toHaveLength(1);
    expect(second?.queuedTurn.messages[0]).toMatchObject({
      otid: "otid-second",
    });

    expect(consumeQueuedTurn(runtime)).toBeNull();
  });

  test("a noCoalesce message never joins a preceding coalescable batch", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const plain: IncomingMessage = {
      type: "message",
      agentId: "agent-1",
      conversationId: "conv-1",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "plain" }],
          otid: "otid-plain",
          client_message_id: "otid-plain",
        },
      ],
    };
    expect(enqueueInboundUserMessage(runtime, plain)).toBe(true);
    expect(
      enqueueInboundUserMessage(
        runtime,
        bridgeMessage("bridge", "otid-bridge"),
      ),
    ).toBe(true);

    const first = consumeQueuedTurn(runtime);
    expect(first?.dequeuedBatch.items).toHaveLength(1);
    expect(first?.queuedTurn.messages[0]).toMatchObject({
      otid: "otid-plain",
    });

    const second = consumeQueuedTurn(runtime);
    expect(second?.dequeuedBatch.items).toHaveLength(1);
    expect(second?.queuedTurn.messages[0]).toMatchObject({
      otid: "otid-bridge",
    });
  });

  test("messages from different connections never coalesce", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    for (const connectionId of ["client-a", "client-b"]) {
      expect(
        enqueueInboundUserMessage(runtime, {
          type: "message",
          connectionId,
          agentId: "agent-1",
          conversationId: "conv-1",
          messages: [
            {
              role: "user",
              content: connectionId,
              client_message_id: `message-${connectionId}`,
            },
          ],
        }),
      ).toBe(true);
    }

    const first = consumeQueuedTurn(runtime);
    const second = consumeQueuedTurn(runtime);
    expect(first?.dequeuedBatch.items).toHaveLength(1);
    expect(first?.queuedTurn.connectionId).toBe("client-a");
    expect(second?.dequeuedBatch.items).toHaveLength(1);
    expect(second?.queuedTurn.connectionId).toBe("client-b");
  });
});

const v1 = {
  hash: "v1",
  tools: [
    { name: "lookup", description: "Lookup", parameters: { type: "object" } },
  ],
};
const v2 = { ...v1, hash: "v2" };
const cleared = { hash: "cleared", tools: [] };

function queuedInput(
  id: string,
  externalTools?: IncomingMessage["externalTools"],
) {
  return {
    ...bridgeMessage(id, id),
    noCoalesce: false,
    connectionId: "client",
    inlineToolOwner: "session:1",
    externalTools,
  };
}

test("idle batches split on omitted, changed and explicitly cleared tool groups", () => {
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-1",
    "conv-1",
  );
  const groups = [undefined, v1, v1, undefined, v2, v1, cleared, undefined];
  for (const [index, group] of groups.entries())
    expect(
      enqueueInboundUserMessage(runtime, queuedInput(String(index), group)),
    ).toBe(true);
  for (const [index, group] of [
    undefined,
    v1,
    undefined,
    v2,
    v1,
    cleared,
    undefined,
  ].entries()) {
    const batch = consumeQueuedTurn(runtime)?.queuedTurn;
    expect(batch?.messages).toHaveLength(index === 1 ? 2 : 1);
    expect(batch?.externalTools).toEqual(group);
  }
  expect(consumeQueuedTurn(runtime)).toBeNull();
});

test("steering and approval continuations split conflicting inline hashes and owners", () => {
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-1",
    "conv-1",
  );
  const turn = { origin: "message", workingDirectory: process.cwd() } as const;
  const plain = runtime.turnLifecycle.begin(turn);
  enqueueInboundUserMessage(runtime, queuedInput("first", v1));
  enqueueInboundUserMessage(runtime, queuedInput("second", v2));
  expect(
    consumeQueuedTurn(runtime, { continuation: true })?.queuedTurn.messages,
  ).toMatchObject([{ otid: "first" }]);
  runtime.turnLifecycle.finish(plain, "end_turn");
  expect(consumeQueuedTurn(runtime)?.queuedTurn.externalTools).toEqual(v2);
  let active = beginInlineTurn(runtime);
  enqueueInboundUserMessage(runtime, queuedInput("matching", v1));
  expect(
    consumeQueuedTurn(runtime, { continuation: true })?.queuedTurn
      .externalTools,
  ).toEqual(v1);
  for (const input of [
    queuedInput("changed", v2),
    queuedInput("clear", cleared),
    { ...queuedInput("replacement", v1), inlineToolOwner: "session:2" },
    { ...queuedInput("other", v1), connectionId: "other" },
  ]) {
    enqueueInboundUserMessage(runtime, input);
    expect(consumeQueuedTurn(runtime)).toBeNull();
    expect(consumeQueuedTurn(runtime, { continuation: true })).toBeNull();
    runtime.turnLifecycle.finish(active, "end_turn");
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toHaveLength(1);
    active = beginInlineTurn(runtime);
  }
  runtime.turnLifecycle.finish(active, "end_turn");
});

function beginInlineTurn(
  runtime: ConversationRuntime,
  toolSelection: TurnToolSelection = {},
) {
  return runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
    inlineExternalTools: {
      hash: v1.hash,
      connectionId: "client",
      inlineToolOwner: "session:1",
      tools: new Map(),
    },
    toolSelection,
  });
}

test("a notification ahead of a matching user message can steer an inline turn", () => {
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-1",
    "conv-1",
  );
  const active = beginInlineTurn(runtime);
  runtime.queueRuntime.enqueue({
    kind: "task_notification",
    source: "task_notification",
    text: "completed",
    agentId: "agent-1",
    conversationId: "conv-1",
  });
  enqueueInboundUserMessage(runtime, queuedInput("STOP", v1));
  const batch = consumeQueuedTurn(runtime, { continuation: true });
  expect(batch?.queuedTurn.messages).toMatchObject([
    { content: "completed" },
    { otid: "STOP" },
  ]);
  expect(runtime.queueRuntime.length).toBe(0);
  runtime.turnLifecycle.finish(active, "end_turn");
});

const selections: TurnToolSelection[] = [
  { clientToolAllowlist: [] },
  { clientToolset: { base: "none" } },
  { clientToolset: { include: ["Read"] } },
  { excludeInteractiveTools: true },
  { excludeInteractiveTools: false },
];
test.each(selections)(
  "same-hash inputs respect %j during batching and steering",
  (selection) => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    enqueueInboundUserMessage(runtime, queuedInput("plain", v1));
    enqueueInboundUserMessage(runtime, {
      ...queuedInput("restricted", v1),
      ...selection,
    });
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toHaveLength(1);
    const withoutInline = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    expect(consumeQueuedTurn(runtime, { continuation: true })).toBeNull();
    runtime.turnLifecycle.finish(withoutInline, "end_turn");
    const plain = beginInlineTurn(runtime);
    expect(consumeQueuedTurn(runtime, { continuation: true })).toBeNull();
    runtime.turnLifecycle.finish(plain, "end_turn");
    const restricted = beginInlineTurn(runtime, structuredClone(selection));
    enqueueInboundUserMessage(runtime, {
      ...queuedInput("matching", v1),
      ...structuredClone(selection),
    });
    enqueueInboundUserMessage(runtime, queuedInput("next"));
    const batch = consumeQueuedTurn(runtime, { continuation: true });
    expect(batch?.queuedTurn).toMatchObject({
      ...selection,
      messages: [{ otid: "restricted" }, { otid: "matching" }],
    });
    expect(consumeQueuedTurn(runtime)).toBeNull();
    runtime.turnLifecycle.finish(restricted, "end_turn");
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toMatchObject([
      { otid: "next" },
    ]);
  },
);
