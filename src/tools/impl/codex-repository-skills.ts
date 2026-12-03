import { cloudSkillDirectoryRevision } from "@/utils/cloud-repository-roots";

export async function registerCodexRepositorySkills(
  scopedRoots: readonly string[],
  setExtraRoots: (roots: string[]) => Promise<unknown>,
  pollIntervalMs = 1_000,
): Promise<{ refresh: () => Promise<void>; stop: () => void } | undefined> {
  if (scopedRoots.length === 0) return undefined;
  const roots = [...scopedRoots];
  const revisions = () => roots.map(cloudSkillDirectoryRevision);
  let registered = revisions();
  const register = () => setExtraRoots(roots);
  const unsupported = (error: unknown) =>
    (error as { code?: number } | null)?.code === -32601;

  try {
    await register();
  } catch (error) {
    if (unsupported(error)) return undefined;
    throw error;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let pending: Promise<void> | undefined;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    timer = undefined;
  };
  const refresh = async () => {
    while (pending) await pending;
    if (stopped) return;
    const current = revisions();
    if (current.some((revision, index) => revision !== registered[index])) {
      pending = register()
        .then(() => {
          registered = current;
        })
        .catch((error: unknown) => {
          if (!unsupported(error)) throw error;
          stop();
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
    }
    updatePolling();
  };
  const updatePolling = () => {
    if (stopped) return;
    if (registered.includes(null)) {
      timer ??= setInterval(() => {
        if (!pending) void refresh().catch(() => undefined);
      }, pollIntervalMs);
      timer.unref();
    } else {
      clearInterval(timer);
      timer = undefined;
    }
  };
  return { refresh, stop };
}
