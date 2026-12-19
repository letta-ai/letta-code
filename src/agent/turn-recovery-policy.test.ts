import { describe, expect, test } from "bun:test";
import { APIError } from "@letta-ai/letta-client/core/error";
import {
  extractConflictDetail,
  getPreStreamErrorAction,
  getRetryDelayMs,
  isApprovalPendingError,
  isConversationBusyError,
  isNonRetryableProviderErrorDetail,
  isProviderStreamTimeoutDetail,
  isProviderTimeoutDetail,
  isProviderTimeoutError,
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

  test("retries a Cloudflare DNS conflict and uses edge backoff", () => {
    const body = {
      cloudflare_error: true,
      error_code: 1001,
      status: 409,
      error_name: "dns_resolution_error",
      zone: "api.example.com",
      ray_id: "abc123",
    };
    for (const error of [
      new APIError(409, body, undefined, new Headers()),
      new APIError(
        409,
        { error: { ...body, message: "DNS error" } },
        undefined,
        new Headers(),
      ),
      new APIError(409, undefined, JSON.stringify(body), new Headers()),
    ]) {
      const detail = extractConflictDetail(error);
      expect(
        getPreStreamErrorAction(detail, 0, 3, {
          status: error.status,
          maxTransientRetries: 3,
        }),
      ).toBe("retry_transient");
      expect(
        getRetryDelayMs({
          category: "transient_provider",
          attempt: 2,
          detail,
        }),
      ).toBe(10000);
    }
  });

  test("rejects Cloudflare blocks and ordinary HTTP conflicts", () => {
    for (const error of [
      new APIError(409, { message: "Conflict" }, undefined, new Headers()),
      new APIError(
        403,
        {
          cloudflare_error: true,
          error_category: "access_denied",
          error_code: 1016,
        },
        undefined,
        new Headers(),
      ),
      new APIError(
        451,
        { cloudflare_error: true, error_category: "legal" },
        undefined,
        new Headers(),
      ),
      new APIError(
        525,
        { cloudflare_error: true, error_category: "tls" },
        undefined,
        new Headers(),
      ),
    ]) {
      expect(
        getPreStreamErrorAction(extractConflictDetail(error), 0, 3, {
          status: error.status,
          maxTransientRetries: 3,
        }),
      ).toBe("rethrow");
    }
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

  test("detects mid-stream idle timeout details alongside initial stream timeouts", () => {
    for (const detail of [
      "Google Vertex API error: Gemini stream sent no events for 180s",
      "Cortex stream sent no events for 60s",
      "Provider stream sent no output within 120s",
      "Stream timed out waiting for provider response",
    ]) {
      expect(isProviderStreamTimeoutDetail(detail)).toBe(true);
      expect(shouldRetryRunMetadataError("error", detail)).toBe(true);
    }

    expect(
      isProviderStreamTimeoutDetail("Google Vertex API error: server error"),
    ).toBe(false);
    expect(
      isProviderStreamTimeoutDetail("stream sent no events formatting error"),
    ).toBe(false);
  });

  test("treats structured llm_timeout and generic timeout text as provider timeouts", () => {
    const generic = "The model request timed out. Please retry.";
    expect(isProviderTimeoutDetail(generic)).toBe(true);
    expect(
      isProviderTimeoutDetail(
        "Google Vertex API error: Gemini stream sent no events for 180s",
      ),
    ).toBe(true);
    expect(
      isProviderTimeoutDetail("Google Vertex API error: server error"),
    ).toBe(false);

    expect(isProviderTimeoutError({ error_type: "llm_timeout" })).toBe(true);
    expect(
      isProviderTimeoutError({ error_type: "llm_error", message: generic }),
    ).toBe(true);
    expect(
      isProviderTimeoutError({
        error_type: "llm_error",
        detail: "server error",
      }),
    ).toBe(false);
    expect(isProviderTimeoutError(null)).toBe(false);
  });
});

describe("getRetryDelayMs", () => {
  const cloudflare521 =
    "521 <!DOCTYPE html><html><head><title>api.letta.com | 521: Web server is down</title></head><body>Cloudflare Ray ID: 9d431b5f6f656c08</body></html>";

  test("backs off Cloudflare 52x retries instead of obeying Retry-After", () => {
    expect(
      [1, 2, 3].map((attempt) =>
        getRetryDelayMs({
          category: "transient_provider",
          attempt,
          detail: cloudflare521,
          retryAfterMs: 60_000,
        }),
      ),
    ).toEqual([5000, 10000, 20000]);
  });

  test("keeps Retry-After for rate limits and other transient errors", () => {
    for (const detail of [
      "Error code: 429 - rate limit exceeded",
      JSON.stringify({
        cloudflare_error: true,
        error_code: 1015,
        error_category: "rate_limit",
        retryable: true,
      }),
      "Connection error",
    ]) {
      expect(
        getRetryDelayMs({
          category: "transient_provider",
          attempt: 3,
          detail,
          retryAfterMs: 7000,
        }),
      ).toBe(7000);
    }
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
