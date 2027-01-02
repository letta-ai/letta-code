import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isCloudRepositoryNames } from "@/utils/cloud-repository-roots";

export const CLOUD_REPOSITORY_CLONE_TIMEOUT_MS = 300_000;
const LOCK_DIRECTORY = "/tmp/letta-github-repository-locks";
const exec = promisify(execFile);

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

export async function waitForCloudRepositoryClones(
  repositories: readonly string[],
  {
    signal,
    lockDirectory = LOCK_DIRECTORY,
    timeoutMs = CLOUD_REPOSITORY_CLONE_TIMEOUT_MS,
    poll = (signal) => delay(100, undefined, { signal }),
  }: {
    signal?: AbortSignal;
    lockDirectory?: string;
    timeoutMs?: number;
    poll?: (signal: AbortSignal) => Promise<void>;
  } = {},
): Promise<void> {
  if (
    (process.platform !== "linux" && lockDirectory === LOCK_DIRECTORY) ||
    !repositories.length
  )
    return;

  signal?.throwIfAborted();
  if (!(await exists(lockDirectory))) {
    signal?.throwIfAborted();
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const waitSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  try {
    await Promise.all(
      [...new Set(repositories)].map(async (repo) => {
        if (!isCloudRepositoryNames([repo])) return;
        const lock = join(lockDirectory, `${repo}.lock`);
        const pending = join(lockDirectory, `${repo}.pending`);
        while (!waitSignal.aborted) {
          const wasPending = await exists(pending);
          if (await exists(lock)) {
            await exec("flock", [lock, "true"], { signal: waitSignal }).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT" && !waitSignal.aborted) throw error;
              },
            );
            if (!(await exists(pending))) return;
          } else if (!wasPending) {
            return;
          }
          await poll(waitSignal);
        }
      }),
    );
  } catch (error) {
    if (!waitSignal.aborted) {
      controller.abort();
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }
  signal?.throwIfAborted();
}
