import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { WORKLOAD_SYSTEMD_SLICE_ENV } from "@/utils/systemd-workload-scope";
import { telemetry } from "./index";
import { shouldReportFailure } from "./sandbox-failure-reporting";

const EVENT = "sandbox_workload_livelock";
const MAX_EVENT_THRESHOLD = 50;
const SLOW_PROBE_MS = 1_000;
const PROBE_TIMEOUT_MS = 5_000;

function probeSlice(slice: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn(
      "systemd-run",
      ["--scope", `--slice=${slice}`, "--", "true"],
      {
        stdio: "ignore",
      },
    );
    const timeout = setTimeout(() => {
      resolve(PROBE_TIMEOUT_MS);
      child.kill("SIGKILL");
    }, PROBE_TIMEOUT_MS);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(performance.now() - start);
      else reject(new Error("Workload probe failed"));
    });
  });
}

function parseCount(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Invalid memory counter");
  }
  return Number(value);
}

function parseEvents(events: string) {
  const fields = new Map(
    events
      .trim()
      .split("\n")
      .map((line) => {
        const [key, value] = line.split(/\s+/);
        return [key, value] as const;
      }),
  );
  return {
    high: parseCount(fields.get("high")),
    max: parseCount(fields.get("max")),
    kills: parseCount(fields.get("oom_kill")),
  };
}

export function createWorkloadCheck(
  slice: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
  probe = probeSlice,
) {
  const parts = slice.slice(0, -".slice".length).split("-");
  const hierarchy = parts.map(
    (_, i) => `${parts.slice(0, i + 1).join("-")}.slice`,
  );
  const directory = `/sys/fs/cgroup/${hierarchy.join("/")}`;
  let previous: ReturnType<typeof parseEvents> | undefined;
  let checking = false;

  return async function check() {
    if (checking) return;
    checking = true;
    try {
      const [events, high, current, max] = await Promise.all(
        ["events", "high", "current", "max"].map(async (name) =>
          (await read(`${directory}/memory.${name}`)).trim(),
        ),
      );
      const sample = parseEvents(events ?? "");
      const highLimit = high === "max" ? null : parseCount(high);
      const used = parseCount(current);
      const limit = max === "max" ? totalmem() : parseCount(max);
      const baseline = previous ?? sample;
      previous = sample;
      const highDelta = sample.high - baseline.high;
      const maxDelta = sample.max - baseline.max;
      const kills = sample.kills - baseline.kills;
      if (highDelta < 0 || maxDelta < 0 || kills < 0) return;
      const reclaim =
        (highDelta > 0 || maxDelta >= MAX_EVENT_THRESHOLD) && kills === 0;
      if (!reclaim && highLimit === null) return;
      const elapsed = await probe(slice).catch(() => null);
      if (elapsed === null || !Number.isFinite(elapsed)) return;
      let reason: "slice_stall" | "memory_livelock" | "memory_high_set";
      if (elapsed >= PROBE_TIMEOUT_MS) reason = "slice_stall";
      else if (reclaim && elapsed >= SLOW_PROBE_MS) reason = "memory_livelock";
      else if (highLimit !== null) reason = "memory_high_set";
      else return;
      if (!shouldReportFailure(`${EVENT}:${reason}`)) return;
      telemetry.trackError(
        EVENT,
        "Sandbox workload memory pressure",
        JSON.stringify({
          reason,
          memory_high_delta: highDelta,
          memory_max_delta: maxDelta,
          oom_kill_delta: kills,
          memory_used_percent: limit
            ? Math.min(100, Math.round((100 * used) / limit))
            : 100,
          probe_ms: Math.max(
            0,
            Math.min(PROBE_TIMEOUT_MS, Math.round(elapsed)),
          ),
          memory_gb: Math.round(totalmem() / 2 ** 30),
        }),
        { omitDebugLogTail: true },
      );
      void telemetry.flush().catch(() => {});
    } catch {
      previous = undefined;
    } finally {
      checking = false;
    }
  };
}

export function watchSandboxWorkloadLivelock(): (() => void) | undefined {
  const slice = process.env[WORKLOAD_SYSTEMD_SLICE_ENV]?.trim();
  if (
    !isManagedCloudRuntime() ||
    process.platform !== "linux" ||
    !slice ||
    slice.length > 255 ||
    !/^[\w.:]+(?:-[\w.:]+)*\.slice$/.test(slice)
  )
    return;
  const check = createWorkloadCheck(slice);
  void check();
  const timer = setInterval(check, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
