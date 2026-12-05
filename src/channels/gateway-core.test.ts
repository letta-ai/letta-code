import { expect, test } from "bun:test";
import type { WsProtocolMessage } from "@/types/app-server-protocol";
import { ChannelGateway } from "./gateway-core";
import {
  FakeClient,
  makeDelivery,
  makeHooks,
  makeQueueUpdate,
  makeSource,
  makeStreamDelta,
  makeTurnFinished,
  TEST_RUNTIME,
} from "./gateway-test-support";

test("serializes progress and terminal hooks behind asynchronous processing", async () => {
  const client = new FakeClient();
  const order: string[] = [];
  let releaseProcessing!: () => void;
  const processingGate = new Promise<void>((resolve) => {
    releaseProcessing = resolve;
  });
  const { hooks } = makeHooks({
    onLifecycle: async (event) => {
      if (event.type !== "processing") {
        order.push(event.type);
        return;
      }
      order.push("processing:start");
      await processingGate;
      order.push("processing:end");
    },
    onProgress: () => {
      order.push("progress");
    },
  });
  const gateway = new ChannelGateway(client, hooks);

  await gateway.submit(makeDelivery({ clientMessageId: "cm-ordered" }));
  client.emit(
    makeStreamDelta({
      message_type: "reasoning_message",
      run_id: "run-ordered",
    }),
  );
  client.emit(makeTurnFinished("end_turn"));
  await Bun.sleep(0);

  expect(order).toEqual(["queued", "processing:start"]);
  releaseProcessing();
  await Bun.sleep(0);
  expect(order).toEqual([
    "queued",
    "processing:start",
    "processing:end",
    "progress",
    "finished",
  ]);

  gateway.close();
});

test("dequeue transition survives split-stream arrival before input acceptance", async () => {
  let releaseInput!: () => void;
  const inputWait = new Promise<void>((resolve) => {
    releaseInput = resolve;
  });
  const client = new FakeClient({
    inputResponse: { accepted: true, disposition: "queued" },
    inputWait,
  });
  const { hooks, lifecycleEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);
  const source = makeSource({ messageId: "early-dequeue" });

  const submission = gateway.submit(
    makeDelivery({ sources: [source], clientMessageId: "cm-early" }),
  );
  for (
    let attempt = 0;
    attempt < 20 && client.submittedInputs.length === 0;
    attempt += 1
  ) {
    await Bun.sleep(0);
  }
  expect(client.submittedInputs).toHaveLength(1);
  client.emit(
    makeQueueUpdate([], TEST_RUNTIME, [
      { client_message_id: "cm-early", disposition: "dequeued" },
    ]),
  );
  releaseInput();
  await submission;
  await Bun.sleep(0);

  expect(lifecycleEvents.map((event) => event.type)).toEqual([
    "queued",
    "processing",
  ]);
  expect(lifecycleEvents[1]).toMatchObject({
    type: "processing",
    sources: [source],
  });
  gateway.close();
});

test("coalesced same-target inputs retain every message-distinct lifecycle source", async () => {
  const client = new FakeClient();
  const { hooks, lifecycleEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);
  const activeSource = makeSource({ messageId: "active" });
  const firstQueuedSource = makeSource({ messageId: "queued-1" });
  const secondQueuedSource = makeSource({ messageId: "queued-2" });

  await gateway.submit(
    makeDelivery({ sources: [activeSource], clientMessageId: "cm-active" }),
  );
  client.inputResponse.disposition = "queued";
  await gateway.submit(
    makeDelivery({
      sources: [firstQueuedSource],
      clientMessageId: "cm-queued-1",
    }),
  );
  await gateway.submit(
    makeDelivery({
      sources: [secondQueuedSource],
      clientMessageId: "cm-queued-2",
    }),
  );

  client.emit(makeTurnFinished("end_turn"));
  client.emit(
    makeQueueUpdate([], TEST_RUNTIME, [
      { client_message_id: "cm-queued-1", disposition: "dequeued" },
      { client_message_id: "cm-queued-2", disposition: "dequeued" },
    ]),
  );
  client.emit(makeTurnFinished("end_turn"));
  await Bun.sleep(0);

  const terminal = lifecycleEvents
    .filter((event) => event.type === "finished")
    .at(-1);
  expect(terminal).toMatchObject({
    type: "finished",
    sources: [firstQueuedSource, secondQueuedSource],
    outcome: "completed",
  });
  gateway.close();
});

test("source steering does not merge sources from a new turn into an active turn", async () => {
  const client = new FakeClient();
  const { hooks, lifecycleEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);

  const source1 = makeSource({ channel: "telegram", chatId: "chat-1" });
  const source2 = makeSource({ channel: "slack", chatId: "chat-2" });

  await gateway.submit(
    makeDelivery({ sources: [source1], clientMessageId: "cm-a" }),
  );

  client.inputResponse.disposition = "queued";
  await gateway.submit(
    makeDelivery({ sources: [source2], clientMessageId: "cm-b" }),
  );

  const processingEvents = lifecycleEvents.filter(
    (e) => e.type === "processing",
  );
  expect(processingEvents).toHaveLength(1);
  const firstProcessing = processingEvents[0];
  if (firstProcessing && firstProcessing.type === "processing") {
    expect(firstProcessing.sources).toEqual([source1]);
  }

  client.emit(makeTurnFinished("end_turn"));

  client.emit(
    makeQueueUpdate([], TEST_RUNTIME, [
      { client_message_id: "cm-b", disposition: "dequeued" },
    ]) as unknown as WsProtocolMessage,
  );
  await Bun.sleep(0);

  const allProcessing = lifecycleEvents.filter((e) => e.type === "processing");
  expect(allProcessing).toHaveLength(2);
  const secondProcessing = allProcessing[1];
  if (secondProcessing && secondProcessing.type === "processing") {
    expect(secondProcessing.sources).toEqual([source2]);
    expect(secondProcessing.sources).not.toContain(source1);
  }

  gateway.close();
});

test("stale approval recovery does not retain an active turn", async () => {
  const client = new FakeClient();
  const { hooks, lifecycleEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);
  const staleSource = makeSource({ chatId: "stale-chat" });
  const nextSource = makeSource({ chatId: "next-chat" });

  expect(await gateway.restoreRuntime(TEST_RUNTIME, [staleSource])).toEqual(
    new Set(),
  );
  await gateway.submit(
    makeDelivery({ sources: [nextSource], clientMessageId: "cm-after-stale" }),
  );

  const processing = lifecycleEvents.find(
    (event) => event.type === "processing",
  );
  expect(processing).toBeDefined();
  if (processing?.type === "processing") {
    expect(processing.sources).toEqual([nextSource]);
  }

  gateway.close();
});

test("serializes routed tool publication with runtime registration", async () => {
  let releaseToolUpdate!: () => void;
  const toolUpdateWait = new Promise<void>((resolve) => {
    releaseToolUpdate = resolve;
  });
  const client = new FakeClient({ toolUpdateWait });
  const { hooks } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);
  const source = makeSource();

  const publication = gateway.updateRoutedRuntimeTools(
    [
      {
        runtimes: [TEST_RUNTIME],
        external_tools: [
          {
            tools: [
              {
                name: "MessageChannel",
                description: "Send a message through a channel",
                parameters: {},
              },
            ],
          },
        ],
      },
    ],
    [{ runtime: TEST_RUNTIME, sources: [source] }],
  );
  const registration = gateway.registerRuntime(TEST_RUNTIME, [source]);

  await Bun.sleep(0);
  expect(client.runtimeToolUpdates).toHaveLength(1);
  expect(client.startedRuntimes).toHaveLength(0);

  releaseToolUpdate();
  await Promise.all([publication, registration]);
  expect(client.startedRuntimes).toHaveLength(1);
  gateway.close();
});

test("tool release skips routed or registered runtimes", async () => {
  const client = new FakeClient();
  const gateway = new ChannelGateway(client, makeHooks().hooks);
  await gateway.releaseRuntimeTools(TEST_RUNTIME, [makeSource()]);
  await gateway.registerRuntime(TEST_RUNTIME);
  await gateway.releaseRuntimeTools(TEST_RUNTIME);
  expect(client.runtimeToolUpdates).toHaveLength(0);
  expect(gateway.getKnownRuntimes()).toEqual([TEST_RUNTIME]);
  gateway.close();
});

test("retries with the same client message ID are idempotent", async () => {
  const client = new FakeClient();
  const { hooks, lifecycleEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);
  const delivery = makeDelivery({ clientMessageId: "cm-stable-retry" });

  await expect(gateway.submit(delivery)).resolves.toBe(true);
  await expect(gateway.submit(delivery)).resolves.toBe(true);

  expect(client.submittedInputs).toHaveLength(1);
  expect(
    lifecycleEvents.filter((event) => event.type === "queued"),
  ).toHaveLength(1);
  gateway.close();
});

test("control request with multiple sources does not dispatch", async () => {
  const client = new FakeClient();
  const { hooks, controlRequestEvents } = makeHooks();
  const gateway = new ChannelGateway(client, hooks);

  const source1 = makeSource({ channel: "telegram", chatId: "chat-1" });
  const source2 = makeSource({ channel: "slack", chatId: "chat-2" });
  await gateway.submit(
    makeDelivery({ sources: [source1, source2], clientMessageId: "cm-multi" }),
  );

  client.emit({
    type: "control_request",
    request_id: "ctrl-2",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "ls" },
      tool_call_id: "call-2",
      permission_suggestions: [],
      blocked_path: null,
    },
    agent_id: "agent-1",
    conversation_id: "conv-1",
  } as unknown as WsProtocolMessage);

  expect(controlRequestEvents).toHaveLength(0);

  gateway.close();
});
