import { describe, expect, test } from "bun:test";
import { APIError } from "@letta-ai/letta-client";
import { ApiRequestError } from "@/backend/api/request";
import { createCloudFixture } from "./cloud-fixture-retry";

const rateLimitBody = {
  error: "Rate limit exceeded for this endpoint. Please slow down and retry.",
  errorCode: "route_rps_rate_limit_exceeded",
};

function sdkRateLimit(retryAfter?: string) {
  return APIError.generate(
    429,
    rateLimitBody,
    undefined,
    new Headers(retryAfter ? { "Retry-After": retryAfter } : {}),
  );
}

function shutdown() {
  return APIError.generate(
    503,
    { errorCode: "cloud_api_shutting_down", admitted: false, retryable: true },
    undefined,
    new Headers({ "Retry-After": "2" }),
  );
}

async function run(errors: unknown[], random = () => 0) {
  const delays: number[] = [];
  let calls = 0;
  const result = createCloudFixture(
    async () => {
      const error = errors[calls++];
      if (error) throw error;
      return "created";
    },
    async (ms) => {
      delays.push(ms);
    },
    random,
  );
  return { result, delays, calls: () => calls };
}

describe("createCloudFixture", () => {
  test("retries SDK 429s honoring Retry-After with bounded jitter", async () => {
    const { result, delays } = await run(
      [sdkRateLimit("1"), sdkRateLimit("3"), sdkRateLimit()],
      () => 0.5,
    );
    expect(await result).toBe("created");
    expect(delays).toEqual([1250, 3500, 2000]);
  });

  test("retries ApiRequestError 429s", async () => {
    const error = new ApiRequestError(
      "API error (429)",
      429,
      JSON.stringify(rateLimitBody),
      new Headers({ "Retry-After": "1" }),
    );
    const { result, delays } = await run([error, error]);
    expect(await result).toBe("created");
    expect(delays).toEqual([1000, 1000]);
  });

  test("caps jitter growth", async () => {
    const errors = Array.from({ length: 8 }, () => sdkRateLimit("1"));
    const { result, delays } = await run(errors, () => 0.999);
    expect(await result).toBe("created");
    expect(Math.max(...delays)).toBeLessThan(1000 + 4000);
  });

  test("stops after the 429 attempt budget", async () => {
    const error = sdkRateLimit("1");
    const { result, delays, calls } = await run(Array(20).fill(error));
    await expect(result).rejects.toBe(error);
    expect(calls()).toBe(9);
    expect(delays).toHaveLength(8);
  });

  test("keeps the 503 shutdown budget without jitter", async () => {
    const error = shutdown();
    const { result, delays, calls } = await run(Array(10).fill(error), () => 1);
    await expect(result).rejects.toBe(error);
    expect(calls()).toBe(4);
    expect(delays).toEqual([2000, 2000, 2000]);
  });

  test("does not wait past a long Retry-After", async () => {
    const error = sdkRateLimit("30");
    const { result, delays } = await run([error]);
    await expect(result).rejects.toBe(error);
    expect(delays).toEqual([]);
  });

  test("does not retry other errors", async () => {
    for (const error of [
      APIError.generate(400, { detail: "bad" }, undefined, new Headers()),
      new ApiRequestError("API error (500)", 500, "boom", new Headers()),
      new Error("network"),
    ]) {
      const { result, delays } = await run([error]);
      await expect(result).rejects.toBe(error);
      expect(delays).toEqual([]);
    }
  });
});
