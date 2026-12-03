import { once } from "node:events";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { seededRandom } from "./metrics.js";

async function writeLoad({ path, bytes, seed, intervalMs }) {
  const file = await open(path, "wx");
  const random = seededRandom(seed);
  const block = Buffer.alloc(4096, 37);
  let writes = 0;
  let flushes = 0;
  try {
    const extent = Buffer.alloc(1024 * 1024, 37);
    let allocated = 0;
    while (allocated < bytes) {
      const length = Math.min(extent.length, bytes - allocated);
      const { bytesWritten } = await file.write(extent, 0, length, allocated);
      if (!bytesWritten)
        throw Error("Scratch file allocation made no progress");
      allocated += bytesWritten;
    }
    await file.datasync();
    parentPort.postMessage("ready");
    const [message] = await once(parentPort, "message");
    if (message === "start") {
      let running = true;
      parentPort.once("message", () => {
        running = false;
      });
      while (running) {
        const next = performance.now() + intervalMs;
        const offset =
          Math.floor(random() * Math.floor(bytes / block.length)) *
          block.length;
        await file.write(block, 0, block.length, offset);
        if (++writes % 8 === 0) {
          await file.datasync();
          flushes++;
        }
        await sleep(Math.max(0, next - performance.now()));
      }
    }
  } finally {
    await file.close();
    await rm(path);
  }
  parentPort.postMessage({ writes, flushes, bytes });
  parentPort.close();
}

if (!isMainThread) await writeLoad(workerData);

export async function prepareDisk(root, seed, count) {
  const workers = Array.from(
    { length: count },
    (_, i) =>
      new Worker(new URL(import.meta.url), {
        workerData: {
          path: join(root, `pressure-${i}`),
          seed: seed + i,
          intervalMs: 10 * count,
          bytes: Math.floor((512 * 1024) / count) * 1024,
        },
      }),
  );
  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
  } catch (error) {
    await Promise.all(workers.map((worker) => worker.terminate()));
    throw error;
  }
  const results = workers.map((worker) =>
    once(worker, "message").then(([stats]) => stats),
  );
  for (const result of results) result.catch(() => {});
  return {
    start() {
      for (const worker of workers) worker.postMessage("start");
    },
    async stop() {
      for (const worker of workers) worker.postMessage("stop");
      return Promise.all(results);
    },
  };
}
