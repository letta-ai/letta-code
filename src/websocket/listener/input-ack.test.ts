import { afterEach, describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import {
  configureMcpOriginatorAuthorityPersistenceForTests,
  resetMcpOriginatorAuthority,
} from "@/agent/mcp-originator-authority";
import { clearMcpOriginatorTokens } from "@/agent/mcp-originator-tokens";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  acknowledgeAdmissionDuplicate,
  acknowledgeInputFrame,
  MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON,
} from "./input-ack";
import {
  ordinaryInputIdentity,
  rememberInputDisposition,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";

type SentFrame = { payload: unknown; errorType: string; context: string };

function makeSend(): {
  send: (
    socket: WebSocket,
    payload: unknown,
    errorType: string,
    context: string,
  ) => boolean;
  sent: SentFrame[];
} {
  const sent: SentFrame[] = [];
  return {
    sent,
    send: (_socket, payload, errorType, context) => {
      sent.push({ payload, errorType, context });
      return true;
    },
  };
}

const SOCKET = {} as WebSocket;

afterEach(() => {
  clearMcpOriginatorTokens();
  configureMcpOriginatorAuthorityPersistenceForTests(null);
  resetMcpOriginatorAuthority();
});

describe("acknowledgeInputFrame originator delivery gate", () => {
  test.each([true, false])(
    "a duplicate ACK carries the single evaluated live-owner proof: %s",
    (live) => {
      const { send, sent } = makeSend();
      let evaluations = 0;
      acknowledgeInputFrame(
        send,
        SOCKET,
        { request_id: "req-duplicate", runtime: undefined } as never,
        true,
        undefined,
        "started",
        "refresh",
        () => {
          evaluations += 1;
          return live;
        },
      );
      expect(evaluations).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.payload).toMatchObject({
        accepted: true,
        duplicate_owner_live: live,
      });
    },
  );

  test("the duplicate fast path attaches and proves the exact terminal consumer", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conversation-1",
    );
    const identity = ordinaryInputIdentity("cm-fast-path");
    expect(
      rememberInputDisposition(runtime, identity, "started", {
        incoming: {
          type: "message",
          agentId: "agent-1",
          conversationId: "conversation-1",
          messages: [],
        },
      }),
    ).toBe(true);
    const { send, sent } = makeSend();
    acknowledgeAdmissionDuplicate(
      {
        safeSocketSend: send,
        socket: SOCKET,
        frame: {
          request_id: "req-fast-path",
          runtime: undefined,
          terminal_consumer_id: "slack:recovery",
        },
      },
      runtime,
      identity,
      "started",
    );
    expect(sent[0]?.payload).toMatchObject({
      accepted: true,
      duplicate_owner_live: true,
    });
    expect(
      [...listener.acceptedInputDispositionLedger.entries.values()][0]
        ?.queuedInput?.incoming.terminalConsumerIds,
    ).toEqual(["slack:recovery"]);
  });

  test("a rejected input acks accepted:false without touching the store", async () => {
    const { send, sent } = makeSend();
    acknowledgeInputFrame(
      send,
      SOCKET,
      {
        request_id: "req-4",
        runtime: undefined,
        super_run_id: "run-a",
        mcp_originator_token: "mst_a",
        mcp_originator_generation: 1,
      } as never,
      false,
      "over capacity",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      accepted: false,
      error: "over capacity",
    });
  });
});

describe("pre-gated install and abort reason", () => {
  test("a pre-commit gate denial carries the non-retryable abortReason on the rejected ack (P2); accepted frames never carry it", async () => {
    const { send, sent } = makeSend();
    acknowledgeInputFrame(
      send,
      SOCKET,
      {
        request_id: "req-9c",
        runtime: undefined,
        super_run_id: "run-a",
      } as never,
      false,
      "Originator authority for this input was permanently rejected",
      undefined,
      undefined,
      undefined,
      { abortReason: MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      accepted: false,
      abortReason: "mcp_originator_denied_permanent",
    });

    const accepted = makeSend();
    acknowledgeInputFrame(
      accepted.send,
      SOCKET,
      { request_id: "req-9d", runtime: undefined } as never,
      true,
      undefined,
      "started",
      undefined,
      undefined,
      { abortReason: MCP_ORIGINATOR_DENIED_PERMANENT_ABORT_REASON },
    );
    expect(accepted.sent).toHaveLength(1);
    expect(accepted.sent[0]?.payload).not.toHaveProperty("abortReason");
  });
});
