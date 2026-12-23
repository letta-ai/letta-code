import type { Letta } from "@letta-ai/letta-client";
import { APIConnectionTimeoutError } from "@letta-ai/letta-client/core/error";

export async function withMetadataTimeout<T>(
  client: Pick<Letta, "timeout">,
  options: Letta.RequestOptions | undefined,
  request: (options?: Letta.RequestOptions) => Promise<T>,
): Promise<T> {
  const override = Number(
    process.env.LETTA_METADATA_TIMEOUT_MS?.trim() || undefined,
  );
  if (override === 0) return request(options);
  const limit =
    Number.isSafeInteger(override) && override > 0 ? override : 10_000;
  const configured = options?.timeout ?? client.timeout;
  const timeout = configured > 0 ? Math.min(configured, limit) : limit;
  const maxRetries = options?.maxRetries ?? 1;
  const overallTimeout =
    timeout * (maxRetries + 1) +
    (maxRetries > 0 ? Math.min(1_000, timeout) : 0);
  const controller = new AbortController();
  const signal = options?.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new APIConnectionTimeoutError());
    controller.abort();
  }, overallTimeout);
  try {
    return await Promise.race([
      request({
        ...options,
        signal,
        timeout,
        maxRetries,
      }),
      deadline.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
