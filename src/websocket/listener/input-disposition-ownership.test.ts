import { expect, test } from "bun:test";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  ordinaryInputIdentity,
  rememberInputDisposition,
} from "./input-disposition";
import { attachTerminalConsumerToLiveAcceptedInput } from "./input-disposition-ownership";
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
