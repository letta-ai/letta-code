import { apiFetch } from "@/backend/api/request";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getRuntimeActingUserAttribution } from "@/runtime-context";
import { isRecord } from "@/utils/type-guards";

const DEFAULT_DELAY_MS = 240_000;
const TERMINAL_REASON =
  /\b(?:unsupported_provider|unsupported_thinking|disabled)\b/;

export function startWorkflowCacheWarmer(
  parentConversationId: string | null | undefined,
  signal?: AbortSignal,
): () => void {
  if (
    !parentConversationId ||
    !/^conv-[A-Za-z0-9_-]+$/.test(parentConversationId) ||
    signal?.aborted ||
    resolveBackendMode() !== "api"
  ) {
    return () => {};
  }

  const path = `/v1/conversations/${parentConversationId}/warm-cache`;
  const actingUserId = getRuntimeActingUserAttribution();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;

  function stop() {
    signal?.removeEventListener("abort", stop);
    clearTimeout(timer);
    controller.abort();
  }

  function schedule(delay: number) {
    if (controller.signal.aborted) return;
    timer = setTimeout(warm, delay);
    timer.unref();
  }

  async function warm() {
    let delay = DEFAULT_DELAY_MS;
    try {
      const response = await apiFetch(path, {
        method: "POST",
        body: {},
        actingUserId,
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(30_000),
        ]),
      });
      if (
        [401, 403, 404, 405].includes(response.status) ||
        (response.status === 400 && TERMINAL_REASON.test(await response.text()))
      ) {
        stop();
        return;
      }
      if (response.status === 200) {
        const result = await response.json();
        if (isRecord(result) && typeof result.warmed === "boolean") {
          const next = result.next_warm_after_ms;
          if (typeof next === "number" && Number.isFinite(next)) {
            delay = Math.min(3_300_000, Math.max(30_000, next));
          }
        }
      } else if (response.status !== 400) {
        await response.body?.cancel();
      }
    } catch {}
    schedule(delay);
  }

  signal?.addEventListener("abort", stop, { once: true });
  schedule(DEFAULT_DELAY_MS);
  return stop;
}
