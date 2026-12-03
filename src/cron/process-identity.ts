import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { uptime } from "node:os";
import { promisify } from "node:util";
import { linuxStartTicks } from "@/utils/durable-lock-async";
import {
  getOwnProcessStartTime,
  getOwnProcessStartTimeSync,
  getProcessCommand,
  getProcessStartTimeSync,
  isPidReusedByNonLetta,
  isSameProcessRunning,
  isSameProcessRunningSync,
  processIdentityOf,
} from "@/utils/process-liveness";

interface ProcessIdentity {
  startTicks: string | null;
  bootId: string | null;
}

interface PidReuseProbe {
  platform: NodeJS.Platform;
  bootTimeMs: () => number;
  getProcessCommand: (pid: number) => string | null;
  getOwnProcessStartTime: () => string | null;
  getProcessStartTime?: (pid: number) => string | null;
}

const BOOT_TIME_SLACK_MS = 60_000;

const defaultPidReuseProbe: PidReuseProbe = {
  platform: process.platform,
  bootTimeMs: () => Date.now() - uptime() * 1000,
  getProcessCommand,
  getOwnProcessStartTime: getOwnProcessStartTimeSync,
};

let pidReuseProbe: PidReuseProbe = defaultPidReuseProbe;

let readProcessIdentityOverride:
  | ((pid: number) => ProcessIdentity | null)
  | null = null;

function readLinuxProcessIdentity(pid: number): ProcessIdentity | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const endCommand = stat.lastIndexOf(")");
    if (endCommand === -1) {
      return null;
    }

    const fields = stat
      .slice(endCommand + 2)
      .trim()
      .split(/\s+/);
    const startTicks = fields[19] ?? null;
    if (!startTicks) {
      return null;
    }

    let bootId: string | null = null;
    try {
      bootId =
        readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {}

    return { startTicks, bootId };
  } catch {
    return null;
  }
}

function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (readProcessIdentityOverride) {
    return readProcessIdentityOverride(pid);
  }
  return readLinuxProcessIdentity(pid);
}

export function captureProcessIdentity(pid: number): {
  process_start_ticks: string | null;
  boot_id: string | null;
  started?: string;
} {
  const identity = readProcessIdentity(pid);
  const started = pidReuseProbe.getProcessStartTime
    ? pidReuseProbe.getProcessStartTime(pid)
    : pid === process.pid
      ? pidReuseProbe.getOwnProcessStartTime()
      : getProcessStartTimeSync(pid);
  return {
    process_start_ticks: identity?.startTicks ?? null,
    boot_id: identity?.bootId ?? null,
    ...(started ? { started } : {}),
  };
}

export function isProcessAlive(
  pid: number,
  owner?: {
    started?: string | null;
    process_start_ticks?: string | null;
    boot_id?: string | null;
    started_at?: string;
  } | null,
): boolean {
  const identity = processIdentityOf({ pid, started: owner?.started });
  if (
    !isSameProcessRunningSync(
      identity,
      pidReuseProbe.getProcessStartTime
        ? { getProcessStartTime: pidReuseProbe.getProcessStartTime }
        : undefined,
    )
  ) {
    return false;
  }

  if (owner) {
    const procIdentity = readProcessIdentity(pid);
    if (procIdentity) {
      if (
        owner.boot_id &&
        procIdentity.bootId &&
        owner.boot_id !== procIdentity.bootId
      ) {
        return false;
      }
      if (
        owner.process_start_ticks &&
        procIdentity.startTicks &&
        owner.process_start_ticks !== procIdentity.startTicks
      ) {
        return false;
      }
    }
  }

  if (owner && !identity.started && pidReuseProbe.platform !== "linux") {
    return !isPidReusedSinceBoot(pid, owner.started_at);
  }

  return true;
}

function isPidReusedSinceBoot(pid: number, startedAt?: string): boolean {
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (
    !Number.isFinite(startedAtMs) ||
    startedAtMs >= pidReuseProbe.bootTimeMs() - BOOT_TIME_SLACK_MS
  ) {
    return false;
  }
  return isPidReusedByNonLetta(pid, pidReuseProbe.getProcessCommand);
}

export function __testOverridePidReuseProbe(
  overrides: Partial<PidReuseProbe> | null,
): void {
  pidReuseProbe = { ...defaultPidReuseProbe, ...overrides };
}

export function __testOverrideReadProcessIdentity(
  fn: ((pid: number) => ProcessIdentity | null) | null,
): void {
  readProcessIdentityOverride = fn;
}

async function linuxIdentity(pid: number): Promise<ProcessIdentity | null> {
  if (process.platform !== "linux") return null;
  const startTicks = await linuxStartTicks(pid);
  if (!startTicks) return null;
  const bootId = await readFile(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).catch(() => "");
  return { startTicks, bootId: bootId.trim() || null };
}

export async function currentCronIdentity() {
  const [identity, started] = await Promise.all([
    linuxIdentity(process.pid),
    getOwnProcessStartTime(),
  ]);
  return {
    process_start_ticks: identity?.startTicks ?? null,
    boot_id: identity?.bootId ?? null,
    ...(started ? { started } : {}),
  };
}

export async function cronOwnerAlive(owner: {
  pid: number;
  started?: string;
  process_start_ticks?: string | null;
  boot_id?: string | null;
  started_at?: string;
}): Promise<boolean> {
  if (!(await isSameProcessRunning(owner))) return false;
  if (owner.boot_id || owner.process_start_ticks) {
    const identity = await linuxIdentity(owner.pid);
    if (owner.boot_id && identity?.bootId && owner.boot_id !== identity.bootId)
      return false;
    if (
      owner.process_start_ticks &&
      identity?.startTicks &&
      owner.process_start_ticks !== identity.startTicks
    )
      return false;
  }
  if (
    !owner.started &&
    process.platform !== "linux" &&
    process.platform !== "win32" &&
    Date.parse(owner.started_at ?? "") <
      Date.now() - uptime() * 1000 - BOOT_TIME_SLACK_MS
  ) {
    const command = await promisify(execFile)(
      "ps",
      ["-p", String(owner.pid), "-o", "command="],
      { timeout: 1000 },
    ).then(
      (result) => result.stdout.trim(),
      () => null,
    );
    return !isPidReusedByNonLetta(owner.pid, () => command);
  }
  return true;
}
