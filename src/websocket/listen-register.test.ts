import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { once } from "node:events";
import {
  RegistrationError,
  registerWithCloud,
  registerWithCloudRetry,
} from "@/websocket/listen-register";
import { createListenerSocket } from "./listener/handshake-deadline";
import { __listenerIdentityTestUtils } from "./listener/identity";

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
    { value: " 1.2.3-beta.1+build.42 ", expected: "1.2.3-beta.1+build.42" },
    { value: "invalid", expected: null },
    { value: undefined, expected: null },
  ])(
    "uses the same client app version for registration and upgrade ($value)",
    async ({ value, expected }) => {
      const original = process.env.LETTA_CLIENT_APP_VERSION;
      const versions: (string | null)[] = [];
      let body: unknown;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request, server) {
          versions.push(request.headers.get("X-Letta-Client-App-Version"));
          if (server.upgrade(request)) return;
          body = await request.json();
          return Response.json({
            connectionId: "conn-1",
            wsUrl: `ws://127.0.0.1:${server.port}`,
          });
        },
        websocket: { message() {} },
      });
      __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
      if (value === undefined) delete process.env.LETTA_CLIENT_APP_VERSION;
      else process.env.LETTA_CLIENT_APP_VERSION = value;
      try {
        const { wsUrl } = await registerWithCloud({
          ...defaultOpts,
          serverUrl: server.url.origin,
        });
        expect(process.env.LETTA_CLIENT_APP_VERSION).toBeUndefined();
        if (expected)
          expect(body).toHaveProperty("metadata.clientAppVersion", expected);
        else expect(body).not.toHaveProperty("metadata.clientAppVersion");
        const socket = createListenerSocket(new URL(wsUrl), defaultOpts.apiKey);
        await once(socket, "open");
        socket.close();
        expect(versions).toEqual([expected, expected]);
      } finally {
        server.stop(true);
        __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
        if (original === undefined) delete process.env.LETTA_CLIENT_APP_VERSION;
        else process.env.LETTA_CLIENT_APP_VERSION = original;
      }
    },
  );

  it("preserves an update requirement without retrying registration", async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json(
        {
          message: "Please update",
          errorCode: "CLIENT_UPDATE_REQUIRED",
        },
        { status: 403 },
      ),
    );
    await expect(
      registerWithCloudRetry(defaultOpts, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        sleep: async () => {
          throw new Error("Unexpected retry");
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "CLIENT_UPDATE_REQUIRED",
      message: expect.stringContaining("CLIENT_UPDATE_REQUIRED"),
    });
  });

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
