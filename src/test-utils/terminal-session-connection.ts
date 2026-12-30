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
  const session: Partial<LettaCodeSession> = {
    onDeviceStatus: () => () => {},
    getDeviceStatus: async () => ({
      isOnline: true,
      isProcessing: false,
      permissionMode: "standard",
      workingDirectory: null,
      memoryDirectory: null,
      pendingControlRequests: [],
      raw: {},
    }),
    ready: async () => ({ agentId: "", conversationId: "", model: undefined }),
    recoverPendingApprovals: async () => ({
      recovered: false,
      unsupported: false,
    }),
    listMessages: async () => ({ messages: [] }),
    stream: () => messages.values() as AsyncGenerator<SDKMessage>,
    send,
    abort,
    close: () => controller.close(),
  };
  return {
    session: session as LettaCodeSession,
    send,
    abort,
    push: (message: SDKMessage) => controller.enqueue(message),
  };
}
