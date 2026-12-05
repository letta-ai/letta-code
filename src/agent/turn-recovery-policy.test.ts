import { describe, expect, test } from "bun:test";
import {
  extractConflictDetail,
  getPreStreamErrorAction,
  getRetryDelayMs,
  isApprovalPendingError,
  isConversationBusyError,
  isNonRetryableProviderErrorDetail,
  rebuildInputWithFreshDenials,
  refreshInputOtidsForNewRequest,
  shouldRetryPostStreamRunError,
  shouldRetryPreStreamTransientError,
  shouldRetryRunMetadataError,
} from "@/agent/turn-recovery-policy";

describe("getPreStreamErrorAction", () => {
  test("conversation busy, budget exhausted → rethrow", () => {
    expect(
      getPreStreamErrorAction(
        "another request is currently being processed",
        3,
        3,
      ),
    ).toBe("rethrow");
  });
});

describe("provider detail retry helpers", () => {
  test("detects non-retryable auth patterns", () => {
    expect(
      isNonRetryableProviderErrorDetail("OpenAI API error: invalid API key"),
    ).toBe(true);
    expect(
      isNonRetryableProviderErrorDetail(
        "Z.ai Chat Completions API stream failed (401): Authentication Failed",
      ),
    ).toBe(true);
    expect(isNonRetryableProviderErrorDetail("Error code: 401")).toBe(true);
  });

  test("post-stream llm_api_error honors explicit non-retryable metadata", () => {
    expect(
      shouldRetryPostStreamRunError({
        stopReason: "llm_api_error",
        errorType: "llm_authentication",
        detail:
          "Z.ai Chat Completions API stream failed (401): Authentication Failed",
        retryable: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryPostStreamRunError({
        stopReason: "llm_api_error",
        detail: "unclassified provider transport failure",
      }),
    ).toBe(true);
  });

  test("ChatGPT usage_limit_reached is non-retryable", () => {
    const detail =
      'RATE_LIMIT_EXCEEDED: ChatGPT rate limit exceeded: {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"team","resets_at":1772074086,"resets_in_seconds":3032}}';

    expect(shouldRetryRunMetadataError("llm_error", detail)).toBe(false);
    expect(shouldRetryPreStreamTransientError({ status: 429, detail })).toBe(
      false,
    );
  });
});

describe("getRetryDelayMs", () => {
  test("uses Retry-After delay when provided for transient retries", () => {
    const detail =
      "521 <!DOCTYPE html><html><head><title>api.letta.com | 521: Web server is down</title></head><body>Cloudflare Ray ID: 9d431b5f6f656c08</body></html>";

    expect(
      getRetryDelayMs({
        category: "transient_provider",
        attempt: 3,
        detail,
        retryAfterMs: 7000,
      }),
    ).toBe(7000);
  });
});

describe("extractConflictDetail", () => {
  test("end-to-end: extraction feeds into classifier correctly", () => {
    const sdkError = {
      error: {
        error: {
          message_type: "error_message",
          error_type: "internal_error",
          message: "An unknown error occurred with the LLM streaming request.",
          detail:
            "CONFLICT: Cannot send a new message: The agent is waiting for approval on a tool call.",
        },
        run_id: "run-abc",
      },
    };
    const detail = extractConflictDetail(sdkError);
    expect(isApprovalPendingError(detail)).toBe(true);
    expect(isConversationBusyError(detail)).toBe(false);
    expect(getPreStreamErrorAction(detail, 0, 3)).toBe(
      "resolve_approval_pending",
    );
  });

  test("end-to-end: TS core busy response retries as conversation busy", () => {
    const sdkError = {
      error: {
        error: "Conversation is busy with another active run.",
      },
    };
    const detail = extractConflictDetail(sdkError);
    expect(isConversationBusyError(detail)).toBe(true);
    expect(getPreStreamErrorAction(detail, 0, 3)).toBe(
      "retry_conversation_busy",
    );
  });
});

describe("rebuildInputWithFreshDenials", () => {
  const userMsg = {
    type: "message" as const,
    role: "user" as const,
    content: "hello",
  };

  test("refreshInputOtidsForNewRequest replaces OTIDs for every item", () => {
    const input = [
      {
        type: "approval" as const,
        approvals: [] as never[],
        otid: "approval-old",
      },
      {
        ...userMsg,
        otid: "message-old",
      },
    ];

    const result = refreshInputOtidsForNewRequest(input);

    expect(result).toHaveLength(2);
    expect(result).not.toBe(input);
    expect(result[0]).not.toBe(input[0]);
    expect(result[1]).not.toBe(input[1]);
    expect(result[0]?.type).toBe("approval");
    expect(result[1]?.type).toBe("message");
    expect(result[0]?.otid).not.toBe("approval-old");
    expect(result[1]?.otid).not.toBe("message-old");
  });

  test("strips stale + prepends fresh denials", () => {
    const input = [
      {
        type: "approval" as const,
        approvals: [
          {
            type: "tool" as const,
            tool_call_id: "stale",
            tool_return: "Interrupted",
            status: "error" as const,
          },
        ],
      },
      userMsg,
    ];
    const result = rebuildInputWithFreshDenials(
      input,
      [{ toolCallId: "real", toolName: "Read", toolArgs: "{}" }],
      "denied",
    );
    expect(result).toHaveLength(2);
    expect(result[0]?.type).toBe("approval");
    expect(result[1]?.type).toBe("message");
  });

  test("preserves local success results and denies only missing pending results", () => {
    const success = {
      type: "tool" as const,
      tool_call_id: "A",
      tool_return: "Done",
      status: "success" as const,
    };
    const result = rebuildInputWithFreshDenials(
      [{ type: "approval", approvals: [success] }, userMsg],
      [
        { toolCallId: "A", toolName: "Read", toolArgs: "{}" },
        { toolCallId: "B", toolName: "Read", toolArgs: "{}" },
      ],
      "denied",
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      type: "approval",
      approvals: [
        success,
        {
          type: "approval",
          tool_call_id: "B",
          approve: false,
          reason: "denied",
        },
      ],
    });
    expect(result[1]).toMatchObject(userMsg);
  });
});
