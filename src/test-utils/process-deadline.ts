import { spyOn } from "bun:test";

export function holdProcessDeadline(timeoutMs: number) {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === timeoutMs ? controller.signal : timeout(ms),
  );
  return {
    expire: () => controller.abort(),
    restore: () => {
      controller.abort();
      clock.mockRestore();
    },
  };
}
