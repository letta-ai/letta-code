import {
  createMemorySyncNoticeTracker,
  getMemorySyncRepoKey,
  type MemorySyncNoticeTracker,
} from "@/agent/memory-post-turn-sync";
import type { ListenerRuntime } from "./types";

const listeners = new WeakMap<ListenerRuntime, ListenerMemorySyncNotices>();

class ListenerMemorySyncNotices {
  private readonly tracker = createMemorySyncNoticeTracker();
  private readonly failedWarmups = new Set<string>();

  readonly postTurn: MemorySyncNoticeTracker = {
    evaluate: (agentId, result, options) => {
      if (
        !result.repositoryName &&
        result.status === "clean" &&
        this.failedWarmups.has(agentId)
      ) {
        return null;
      }
      return this.tracker.evaluate(agentId, result, options);
    },
    clear: (repoKey) => this.tracker.clear(repoKey),
  };

  failedWarmup(agentId: string, detail: string): string | null {
    this.failedWarmups.add(agentId);
    return this.tracker.evaluate(agentId, {
      status: "push_failed",
      summary: detail,
      repoDir: "",
      localOnly: false,
    });
  }

  recoveredWarmup(agentId: string): void {
    if (this.failedWarmups.delete(agentId)) {
      this.tracker.clear(getMemorySyncRepoKey(agentId, {}));
    }
  }
}

export function listenerMemorySyncNotices(
  listener: ListenerRuntime,
): ListenerMemorySyncNotices {
  let notices = listeners.get(listener);
  if (!notices) {
    notices = new ListenerMemorySyncNotices();
    listeners.set(listener, notices);
  }
  return notices;
}
