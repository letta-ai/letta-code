import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import { type TelemetrySurface, telemetry } from "@/telemetry";
import { MAX_QUEUED_EVENTS } from "./event-queue";

type TelemetryTestState = {
  events: unknown[];
  messageCount: number;
  currentAgentId: string | null;
  surface: TelemetrySurface;
  sessionEndTracked: boolean;
  inflightFlush: Promise<void> | null;
  isCloudUser: () => boolean;
};

const telemetryState = telemetry as unknown as TelemetryTestState;

function deleteEnvVarCaseInsensitive(name: string): void {
  const normalized = name.toLowerCase();
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === normalized) {
      delete process.env[key];
    }
  }
}

describe("telemetry flush batching", () => {
  const originalTelemetry = process.env.LETTA_CODE_TELEM;
  const originalFetch = globalThis.fetch;
  const originalGetSettingsWithSecureTokens =
    settingsManager.getSettingsWithSecureTokens;
  const originalGetSettings = settingsManager.getSettings;

  beforeEach(() => {
    process.env.LETTA_CODE_TELEM = "1";
    telemetry.cleanup();
    telemetryState.events = [];
    telemetryState.messageCount = 0;
    telemetryState.currentAgentId = null;
    telemetryState.surface = "letta_code_tui";
    telemetryState.sessionEndTracked = false;
    telemetryState.inflightFlush = null;
    deleteEnvVarCaseInsensitive("LETTA_API_KEY");
    deleteEnvVarCaseInsensitive("LETTA_TELEMETRY_DISABLED");
    deleteEnvVarCaseInsensitive("LETTA_BASE_URL");
    settingsManager.getSettings = mock(() => ({
      env: {},
    })) as unknown as typeof settingsManager.getSettings;
    settingsManager.getSettingsWithSecureTokens = mock(async () => ({
      env: { LETTA_API_KEY: "settings-key" },
    })) as unknown as typeof settingsManager.getSettingsWithSecureTokens;
  });

  afterEach(() => {
    process.env.LETTA_CODE_TELEM = originalTelemetry;
    globalThis.fetch = originalFetch;
    settingsManager.getSettingsWithSecureTokens =
      originalGetSettingsWithSecureTokens;
    settingsManager.getSettings = originalGetSettings;
  });

  test("scrubs errors and nested data before queueing without mutating inputs", () => {
    const recentChunks = [
      {
        details: [{ api_key: "private", message: "Bearer example" }],
        count: 2,
      },
    ];
    telemetry.trackError(
      "headless_turn_failed",
      "Request failed: sk-proj-example auth_token=private",
      '{"password":"two words","prompt_tokens":42}',
      { recentChunks, omitDebugLogTail: true },
    );

    expect(telemetryState.events[0]).toMatchObject({
      data: {
        error_type: "headless_turn_failed",
        error_message: "Request failed: [REDACTED] auth_token=[REDACTED]",
        context: '{"password":"[REDACTED]","prompt_tokens":42}',
        recent_chunks: [
          {
            details: [{ api_key: "[REDACTED]", message: "Bearer [REDACTED]" }],
            count: 2,
          },
        ],
      },
    });
    expect(recentChunks[0]?.details[0]?.api_key).toBe("private");
  });

  test("removes provider keys and URL credentials from tool diagnostics", () => {
    const keys = [
      "sk-ant-example",
      "sk-or-v1-example",
      "sk-let-example",
      `AIza${"a".repeat(35)}`,
      "nvapi-example",
      "gsk_example",
      "ghp_example",
      "gho_example",
      "ghs_example",
      "github_pat_example",
      "phx_example",
      "xoxb-example",
    ];
    const stderr = `Request to https://user:pass@example.com/api failed: ${keys.join(" ")}`;
    telemetry.trackToolUsage("fetch", false, 42, 0, "http_error", stderr);
    expect(telemetryState.events[0]).toMatchObject({
      data: {
        stderr: `Request to https://[REDACTED]@example.com/api failed: ${keys.map(() => "[REDACTED]").join(" ")}`,
      },
    });
  });

  test("concurrent flush() callers share one in-flight POST", async () => {
    const deferred: { resolve: (value: Response) => void } = {
      resolve: () => {},
    };
    const pending = new Promise<Response>((resolve) => {
      deferred.resolve = resolve;
    });
    const fetchMock = mock(() => pending);
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    telemetry.trackUserInput("hello", "user", "model-1");

    const a = telemetry.flush();
    const b = telemetry.flush();
    const c = telemetry.flush();

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    deferred.resolve(new Response(null, { status: 200 }));
    await Promise.all([a, b, c]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(telemetryState.events).toHaveLength(0);
  });

  test("drain re-runs flush when new events arrive mid-drain", async () => {
    let firstCall = true;
    const fetchMock = mock(async () => {
      if (firstCall) {
        firstCall = false;
        telemetry.trackUserInput("late", "user", "model-1");
      }
      return new Response(null, { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    telemetry.trackUserInput("first", "user", "model-1");

    const drainable = telemetry as unknown as { drain: () => Promise<void> };
    await drainable.drain();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(telemetryState.events).toHaveLength(0);
  });

  test("permanent 4xx rejection drops the failed group instead of re-queueing it", async () => {
    const sentTypes: string[][] = [];
    const fetchMock = mock(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          events: { type: string }[];
        };
        const types = body.events.map((event) => event.type);
        sentTypes.push(types);
        return new Response(null, {
          status: types.includes("channel_gateway_lifecycle") ? 400 : 200,
        });
      },
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    telemetry.trackChannelGatewayLifecycle({
      lifecycle_event: "exit",
      restart_attempt: 0,
      max_restart_attempts: 5,
      restore_mode: "enabled_accounts",
      channel_types: ["telegram"],
      exit_code: 1,
    });
    await telemetry.flush();
    expect(telemetryState.events).toHaveLength(0);

    telemetry.trackUserInput("hello", "user", "model-1");
    await telemetry.flush();

    expect(sentTypes).toEqual([["channel_gateway_lifecycle"], ["user_input"]]);
    expect(telemetryState.events).toHaveLength(0);
  });

  test("failed flush re-queue is capped at MAX_QUEUED_EVENTS, oldest dropped", async () => {
    const fetchMock = mock(async () => new Response(null, { status: 500 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const overflow = 10;
    telemetryState.events = Array.from(
      { length: MAX_QUEUED_EVENTS + overflow },
      (_, i) => ({
        type: "tool_usage",
        timestamp: new Date().toISOString(),
        data: { seq: i },
      }),
    );

    await telemetry.flush();

    const events = telemetryState.events as { data: { seq: number } }[];
    expect(events).toHaveLength(MAX_QUEUED_EVENTS);
    expect(events[0]?.data.seq).toBe(overflow);
    expect(events[events.length - 1]?.data.seq).toBe(
      MAX_QUEUED_EVENTS + overflow - 1,
    );
  });
});
