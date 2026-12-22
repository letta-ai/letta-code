import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { totalmem } from "node:os";
import { telemetry } from "./index";
import { resetFailureRateLimitForTest } from "./sandbox-failure-reporting";
import { createWorkloadCheck } from "./workload-livelock";

let track: ReturnType<typeof spyOn<typeof telemetry, "trackError">>;
let flush: ReturnType<typeof spyOn<typeof telemetry, "flush">>;

beforeEach(() => {
  track = spyOn(telemetry, "trackError").mockImplementation(() => {});
  flush = spyOn(telemetry, "flush").mockResolvedValue(undefined);
});

afterEach(() => {
  track.mockRestore();
  flush.mockRestore();
  resetFailureRateLimitForTest();
});

function fixture(duration = 12) {
  const files = new Map([
    ["memory.events", "low 0\nhigh 7\nmax 3\noom 1\noom_kill 1\n"],
    ["memory.high", "max\n"],
    ["memory.current", "750"],
    ["memory.max", "1000"],
  ]);
  const probes: string[] = [];
  const check = createWorkloadCheck(
    "app-work.slice",
    async (path) => {
      const value = files.get(
        path.replace(/^\/sys\/fs\/cgroup\/app\.slice\/app-work\.slice\//, ""),
      );
      if (value === undefined) throw new Error("Missing cgroup file");
      return value;
    },
    async (slice) => {
      probes.push(slice);
      return duration;
    },
  );
  return { files, probes, check };
}

test("idle samples, OOM kills and counter resets establish baselines without probes", async () => {
  const { check, files, probes } = fixture(1_000);
  await check();
  await check();
  files.set("memory.events", "high 9\nmax 5\noom_kill 2");
  await check();
  files.set("memory.events", "high 0\nmax 0\noom_kill 0");
  await check();
  expect(probes).toEqual([]);
  files.set("memory.events", "high 0\nmax 50\noom_kill 0");
  await Promise.all([check(), check()]);
  expect(probes).toEqual(["app-work.slice"]);
  expect(track).toHaveBeenCalledWith(
    "sandbox_workload_livelock",
    expect.any(String),
    expect.any(String),
    { omitDebugLogTail: true },
  );
  expect(JSON.parse(track.mock.calls[0]?.[2] ?? "")).toEqual({
    reason: "memory_livelock",
    memory_high_delta: 0,
    memory_max_delta: 50,
    oom_kill_delta: 0,
    memory_used_percent: 75,
    probe_ms: 1_000,
    memory_gb: Math.round(totalmem() / 2 ** 30),
  });
  files.set("memory.events", "high 0\nmax 100\noom_kill 0");
  await check();
  expect(track).toHaveBeenCalledTimes(1);
  expect(flush).toHaveBeenCalledTimes(1);
});

test("healthy max growth skips small deltas and stays silent after fast probes", async () => {
  const { check, files, probes } = fixture(999);
  await check();
  files.set("memory.events", "high 7\nmax 52\noom_kill 1");
  await check();
  expect(probes).toEqual([]);
  files.set("memory.events", "high 7\nmax 102\noom_kill 1");
  await check();
  files.set("memory.events", "high 7\nmax 502\noom_kill 1");
  await check();
  expect(probes).toHaveLength(2);
  expect(track).not.toHaveBeenCalled();
  expect(flush).not.toHaveBeenCalled();
});

test.each([
  [99, "memory_high_set"],
  [1_000, "memory_livelock"],
  [5_000, "slice_stall"],
] as const)(
  "high growth under a finite limit with a %i ms probe reports %s",
  async (duration, reason) => {
    const { check, files } = fixture(duration);
    await check();
    files.set("memory.high", "512");
    files.set("memory.events", "high 8\nmax 3\noom_kill 1");
    await check();
    expect(JSON.parse(track.mock.calls[0]?.[2] ?? "")).toMatchObject({
      reason,
    });
  },
);

test("a finite high limit triggers a canary even on the first sample", async () => {
  const { check, files } = fixture();
  files.set("memory.high", "512");
  files.set("memory.max", "max");
  await check();
  expect(JSON.parse(track.mock.calls[0]?.[2] ?? "")).toMatchObject({
    reason: "memory_high_set",
    memory_high_delta: 0,
    memory_max_delta: 0,
    memory_used_percent: 0,
  });
  expect(flush).toHaveBeenCalledTimes(1);
});

test("missing and malformed samples break continuity before high growth confirms a stall", async () => {
  const { check, files, probes } = fixture(5_000);
  await check();
  files.delete("memory.current");
  await check();
  files.set("memory.current", "1500");
  files.set("memory.events", "high 99\nmax 3\noom_kill invalid");
  await check();
  files.set("memory.events", "high 100\nmax 3\noom_kill 1");
  await check();
  expect(probes).toEqual([]);
  files.set("memory.events", "high 101\nmax 3\noom_kill 1");
  await check();
  expect(JSON.parse(track.mock.calls[0]?.[2] ?? "")).toMatchObject({
    reason: "slice_stall",
    memory_high_delta: 1,
    probe_ms: 5000,
    memory_used_percent: 100,
  });
  expect(flush).toHaveBeenCalledTimes(1);
});
