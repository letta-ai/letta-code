import { mock } from "bun:test";
import type { LettaCodeSession, SDKMessage } from "@letta-ai/letta-agent-sdk";

export function connection() {
  let controller!: ReadableStreamDefaultController<SDKMessage>;
  const messages = new ReadableStream<SDKMessage>({
    start(stream) {
      controller = stream;
    },
  });
  const send = mock(async (_text: string, _options: { otid: string }) => {});
  const abort = mock(async () => {});
  const session = {
    onDeviceStatus: () => () => {},
    getDeviceStatus: async () => ({}),
    ready: async () => ({}),
    recoverPendingApprovals: async () => ({}),
    listMessages: async () => ({ messages: [] }),
    stream: () => messages.values(),
    send,
    abort,
    close: () => controller.close(),
  };
  return {
    session: session as unknown as LettaCodeSession,
    send,
    abort,
    push: (message: SDKMessage) => controller.enqueue(message),
  };
}
