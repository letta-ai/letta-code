import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  RegistrationError,
  registerWithCloud,
  registerWithCloudRetry,
} from "@/websocket/listen-register";

const defaultOpts = {
  serverUrl: "https://api.example.com",
  apiKey: "sk-test-key",
  deviceId: "device-123",
  connectionName: "test-machine",
};

const mockFetch = mock(() => {
  throw new Error("fetch not mocked for this test");
});

beforeEach(() => {
  mockFetch.mockReset();
});

describe("registerWithCloud", () => {
  it.each([
    { phase: "fetch", attemptTimeoutMs: undefined },
    { phase: "json", attemptTimeoutMs: 4_000 },
  ])(
    "retries a timeout during $phase with only the remaining budget",
    async ({ phase, attemptTimeoutMs }) => {
      const limit = attemptTimeoutMs ?? 15_000;
      let now = 0;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const controller = new AbortController();
      const timeout = spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(controller.signal)
        .mockReturnValueOnce(new AbortController().signal);
      const errors: Error[] = [];
      try {
        const fetchImpl = async (_url: unknown, init?: RequestInit) => {
          const signal = init?.signal;
          if (signal === controller.signal) {
            const expire = () => {
              now += limit;
              controller.abort(new DOMException("Timed out", "TimeoutError"));
              signal.throwIfAborted();
            };
            if (phase === "fetch") expire();
            return new Response(new ReadableStream({ pull: expire }));
          }
          signal?.throwIfAborted();
          return Response.json({
            connectionId: "conn-2",
            wsUrl: "wss://example.com",
          });
        };
        const result = await registerWithCloudRetry(defaultOpts, {
          fetchImpl: Object.assign(fetchImpl, { preconnect: () => {} }),
          attemptTimeoutMs,
          maxDurationMs: limit + 1_500,
          random: () => 0,
          sleep: async (delay) => {
            now += delay;
          },
          onRetry: (_, __, error) => errors.push(error),
        });

        expect(result.connectionId).toBe("conn-2");
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(RegistrationError);
        expect(errors[0]).toMatchObject({ statusCode: 0 });
        expect(timeout.mock.calls).toEqual([[limit], [500]]);
      } finally {
        clock.mockRestore();
        timeout.mockRestore();
      }
    },
  );

  it("does not retry when Retry-After exceeds the remaining budget", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("busy", { status: 429, headers: { "Retry-After": "3" } }),
    );
    await expect(
      registerWithCloudRetry(defaultOpts, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        maxDurationMs: 2_000,
        sleep: async () => {
          throw new Error("Unexpected retry");
        },
      }),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it("keeps malformed JSON fatal when the request has not timed out", async () => {
    mockFetch.mockResolvedValueOnce(new Response("{"));
    await expect(
      registerWithCloudRetry(defaultOpts, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        sleep: async () => {
          throw new Error("Unexpected retry");
        },
      }),
    ).rejects.toMatchObject({ statusCode: 200 });
  });

  it("throws on unexpected response shape (missing fields)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ connectionId: "conn-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      registerWithCloud(defaultOpts, mockFetch as unknown as typeof fetch),
    ).rejects.toThrow("missing connectionId or wsUrl");
  });

  it("retries rate limited registration instead of treating 429 as fatal", async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error:
              "Rate limit exceeded for this endpoint. Please slow down and retry.",
            errorCode: "route_rps_rate_limit_exceeded",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "3",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connectionId: "conn-3",
            wsUrl: "wss://example.com",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const retryEvents: Array<{
      attempt: number;
      delayMs: number;
      message: string;
    }> = [];
    const slept: number[] = [];
    const result = await registerWithCloudRetry(defaultOpts, {
      fetchImpl: mockFetch as unknown as typeof fetch,
      random: () => 0,
      sleep: async (delayMs) => {
        slept.push(delayMs);
      },
      onRetry: (attempt, delayMs, error) => {
        retryEvents.push({ attempt, delayMs, message: error.message });
      },
    });

    expect(result.connectionId).toBe("conn-3");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([3000]);
    expect(retryEvents).toEqual([
      {
        attempt: 1,
        delayMs: 3000,
        message:
          "HTTP 429: Rate limit exceeded for this endpoint. Please slow down and retry. (route_rps_rate_limit_exceeded)",
      },
    ]);
  });
});
