import { apiFetch } from "@/backend/api/request";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getRuntimeActingUserAttribution } from "@/runtime-context";
import { isRecord } from "@/utils/type-guards";

const DEFAULT_DELAY_MS = 240_000;
const TERMINAL_REASON =
  /\b(?:unsupported_provider|unsupported_thinking|disabled)\b/;

function scheduleTimer(run: () => void | Promise<void>, delay: number) {
  const timer = setTimeout(run, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

export interface WorkflowCacheWarmerOptions {
  schedule?: typeof scheduleTimer;
  request?: typeof apiFetch;
}

export function startWorkflowCacheWarmer(
  parentConversationId: string | null | undefined,
  signal?: AbortSignal,
  {
    schedule = scheduleTimer,
    request = apiFetch,
  }: WorkflowCacheWarmerOptions = {},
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
  let cancel = schedule(warm, DEFAULT_DELAY_MS);

  function stop() {
    signal?.removeEventListener("abort", stop);
    cancel();
    controller.abort();
  }

  async function warm() {
    const timeout = new AbortController();
    cancel = schedule(() => timeout.abort(), 30_000);
    let delay = DEFAULT_DELAY_MS;
    try {
      const response = await request(path, {
        method: "POST",
        body: {},
        actingUserId,
        signal: AbortSignal.any([controller.signal, timeout.signal]),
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
    if (controller.signal.aborted) return;
    cancel();
    cancel = schedule(warm, delay);
  }

  signal?.addEventListener("abort", stop, { once: true });
  return stop;
}
