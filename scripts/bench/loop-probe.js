import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";

function snapshot(histogram) {
  const ms = (percentile) => histogram.percentile(percentile) / 1e6;
  return {
    samples: histogram.count,
    p50: ms(50),
    p95: ms(95),
    p99: ms(99),
    max: histogram.max / 1e6,
  };
}

if (isMainThread) {
  const localFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(function fetchLocal(input, init) {
    const url = new URL(input?.url ?? input);
    if (url.hostname !== "127.0.0.1") {
      return Promise.reject(
        new Error(`Benchmark only serves loopback requests: ${url.hostname}`),
      );
    }
    return localFetch(input, init);
  }, localFetch);

  const histogram = monitorEventLoopDelay({ resolution: 1 });
  const window = process.versions.bun
    ? null
    : monitorEventLoopDelay({ resolution: 1 });
  const windows = [];
  let timer;
  let start;
  function recordWindow() {
    windows.push({
      elapsedMs: performance.now() - start,
      ...snapshot(window ?? histogram),
    });
    window?.reset();
  }
  const server = createServer((request, response) => {
    let result;
    if (request.url === "/start") {
      histogram.reset();
      window?.reset();
      histogram.enable();
      window?.enable();
      start = performance.now();
      windows.length = 0;
      timer = setInterval(() => {
        recordWindow();
        const sample = {
          pid: process.pid,
          elapsedMs: performance.now() - start,
          ...snapshot(histogram),
        };
        process.stdout.write(`BENCH_LOOP ${JSON.stringify(sample)}\n`);
      }, 10_000);
      result = {
        pid: process.pid,
        version: process.versions.bun ?? process.version,
      };
    } else if (request.url === "/stop") {
      clearInterval(timer);
      histogram.disable();
      window?.disable();
      recordWindow();
      result = {
        ...snapshot(histogram),
        windows,
        windowMode: window ? "interval" : "cumulative",
      };
    } else if (request.url === "/ping") {
      result = { success: true };
    } else {
      response.writeHead(404).end();
      return;
    }
    response.end(JSON.stringify(result));
  }).listen(0, "127.0.0.1", () => {
    process.stdout.write(
      `BENCH_PROBE ${process.pid} ${server.address().port}\n`,
    );
  });
}
