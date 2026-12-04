import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  configureMcpOriginatorAuthorityPersistenceForTests,
  markMcpOriginatorTerminal,
  mcpOriginatorAuthorityPermitsUse,
  resetMcpOriginatorAuthority,
} from "@/agent/mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  gateMcpOriginatorDeliveryAdmission,
  getMcpOriginatorToken,
  mcpOriginatorTokenCount,
} from "@/agent/mcp-originator-tokens";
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
  test("a frame with no originator stamp acks normally", async () => {
    const { send, sent } = makeSend();
    acknowledgeInputFrame(
      send,
      SOCKET,
      { request_id: "req-3", runtime: undefined } as never,
      true,
      undefined,
      "queued",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({ accepted: true });
  });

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

  test("a later successful attachment upgrades a transient false ACK proof", async () => {
    const { send, sent } = makeSend();
    let evaluations = 0;
    const gate = await gateMcpOriginatorDeliveryAdmission({
      super_run_id: "run-retry",
      mcp_originator_token: "mst_retry",
      mcp_originator_generation: 1,
    });
    acknowledgeInputFrame(
      send,
      SOCKET,
      {
        request_id: "req-duplicate-retry",
        runtime: undefined,
        super_run_id: "run-retry",
        mcp_originator_token: "mst_retry",
        mcp_originator_generation: 1,
      } as never,
      true,
      undefined,
      "started",
      "refresh",
      () => ++evaluations === 2,
      { preGated: gate.delivery },
    );
    expect(evaluations).toBe(2);
    expect(sent[0]?.payload).toMatchObject({
      accepted: true,
      duplicate_owner_live: true,
    });
    expect(await getMcpOriginatorToken("run-retry")).toBe("mst_retry");
  });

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
  test("a pre-gated ack installs WITHOUT a second admission decision: a retirement landing in the gate→ack gap cannot flip the committed input to denied (P1)", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-ack-pregate-"));
    try {
      configureMcpOriginatorAuthorityPersistenceForTests(
        join(root, "authority.json"),
      );
      resetMcpOriginatorAuthority();

      const frame = {
        request_id: "req-9",
        runtime: undefined,
        super_run_id: "run-a",
        mcp_originator_token: "mst_a",
        mcp_originator_generation: 1,
      } as never;
      const gate = await gateMcpOriginatorDeliveryAdmission(frame);
      expect(gate.verdict).toBe("admitted");
      expect(gate.delivery?.token).toBe("mst_a");

      await markMcpOriginatorTerminal("run-a", 1);

      const { send, sent } = makeSend();
      acknowledgeInputFrame(
        send,
        SOCKET,
        frame,
        true,
        undefined,
        "started",
        undefined,
        undefined,
        { preGated: gate.delivery },
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.payload).toMatchObject({ accepted: true });
      expect(mcpOriginatorTokenCount()).toBe(1);
      expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
      expect(await mcpOriginatorAuthorityPermitsUse("run-a", 1)).toBe("no");
    } finally {
      configureMcpOriginatorAuthorityPersistenceForTests(null);
      resetMcpOriginatorAuthority();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extras.preGated === null records NOTHING even for a stamped frame (the gate ran; the frame carried no stamp)", async () => {
    const { send, sent } = makeSend();
    acknowledgeInputFrame(
      send,
      SOCKET,
      {
        request_id: "req-9b",
        runtime: undefined,
        super_run_id: "run-a",
        mcp_originator_token: "mst_a",
        mcp_originator_generation: 1,
      } as never,
      true,
      undefined,
      "started",
      undefined,
      undefined,
      { preGated: null },
    );
    expect(sent).toHaveLength(1);
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
  });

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
