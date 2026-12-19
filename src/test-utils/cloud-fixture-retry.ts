import { parseRetryAfterHeaderMs } from "@/agent/turn-recovery-policy";
import { isCloudApiShutdownRejection } from "@/utils/cloud-api-shutdown";

const MAX_SHUTDOWN_RETRIES = 3;
const MAX_RATE_LIMIT_RETRIES = 8;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_JITTER_MS = 4_000;

function retryAfterMs(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("headers" in error))
    return null;
  return error.headers instanceof Headers
    ? parseRetryAfterHeaderMs(error.headers.get("Retry-After"))
    : null;
}

function isRateLimited(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 429
  );
}

export async function createCloudFixture<T>(
  create: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
  random: () => number = Math.random,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await create();
    } catch (error) {
      const rateLimited = isRateLimited(error);
      if (!rateLimited && !isCloudApiShutdownRejection(error)) throw error;
      if (
        attempt >= (rateLimited ? MAX_RATE_LIMIT_RETRIES : MAX_SHUTDOWN_RETRIES)
      )
        throw error;
      const delayMs = retryAfterMs(error) ?? 1000;
      if (delayMs > MAX_RETRY_AFTER_MS) throw error;
      const jitterMs = rateLimited
        ? Math.floor(random() * Math.min(500 * 2 ** attempt, MAX_JITTER_MS))
        : 0;
      await wait(delayMs + jitterMs);
    }
  }
}
