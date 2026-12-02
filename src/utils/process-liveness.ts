import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { promisify } from "node:util";

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code !== "ESRCH" && code !== "ERR_INVALID_ARG_TYPE";
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

const PROCESS_START_LOOKUP_TIMEOUT_MS = 5_000;

type WindowsStartTimeLookup = (pid: number) => string | null;
let windowsStartTimeLookup: WindowsStartTimeLookup | null | undefined;

function getWindowsStartTimeLookup(): WindowsStartTimeLookup | null {
  if (windowsStartTimeLookup === undefined) {
    try {
      const { getProcessStartTime } = createRequire(import.meta.url)(
        "napi-windows-process-start-time",
      );
      const fileTimeEpochTicks = 504911232000000000n;
      windowsStartTimeLookup = (pid) => {
        if (pid > 0xffffffff) return null;
        const token: string | null = getProcessStartTime(pid);
        return token === null
          ? null
          : (
              BigInt(token.slice("win32:".length)) - fileTimeEpochTicks
            ).toString();
      };
    } catch {
      windowsStartTimeLookup = null;
    }
  }
  return windowsStartTimeLookup;
}

function buildStartTimeCommand(pid: number): {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
} {
  return process.platform === "win32"
    ? {
        command: "powershell",
        args: [
          "-NoProfile",
          "-Command",
          `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`,
        ],
      }
    : {
        command: "ps",
        args: ["-o", "lstart=", "-p", String(pid)],
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      };
}

export async function getProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const lookup = getWindowsStartTimeLookup();
    if (lookup) return lookup(pid);
  }
  const { command, args, env } = buildStartTimeCommand(pid);
  try {
    const { stdout } = await promisify(execFile)(command, args, {
      ...(env ? { env } : {}),
      timeout: PROCESS_START_LOOKUP_TIMEOUT_MS,
      windowsHide: true,
    });
    const started = stdout.trim();
    return started.length > 0 ? started : null;
  } catch {
    return null;
  }
}

export function getProcessStartTimeSync(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const lookup = getWindowsStartTimeLookup();
    if (lookup) return lookup(pid);
  }
  const { command, args, env } = buildStartTimeCommand(pid);
  try {
    const stdout = execFileSync(command, args, {
      ...(env ? { env } : {}),
      encoding: "utf-8",
      timeout: PROCESS_START_LOOKUP_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const started = stdout.trim();
    return started.length > 0 ? started : null;
  } catch {
    return null;
  }
}

let ownStartTime: Promise<string | null> | undefined;
let ownStartTimeValue: string | undefined;

export function getOwnProcessStartTime(): Promise<string | null> {
  if (ownStartTimeValue !== undefined) {
    return Promise.resolve(ownStartTimeValue);
  }
  if (!ownStartTime) {
    const lookup = getProcessStartTime(process.pid);
    ownStartTime = lookup;
    void lookup.then((started) => {
      if (ownStartTime !== lookup) return;
      if (started === null) {
        ownStartTime = undefined;
      } else {
        ownStartTimeValue = started;
      }
    });
  }
  return ownStartTime;
}

export function getOwnProcessStartTimeSync(): string | null {
  if (ownStartTimeValue !== undefined) {
    return ownStartTimeValue;
  }
  const started = getProcessStartTimeSync(process.pid);
  if (started !== null) {
    ownStartTimeValue = started;
    ownStartTime = Promise.resolve(started);
  }
  return started;
}

export function resetOwnProcessStartTimeForTests(): void {
  ownStartTime = undefined;
  ownStartTimeValue = undefined;
}

export interface ProcessIdentity {
  pid: number;
  started?: string;
}

export interface ProcessLivenessProbes {
  isProcessAlive?: (pid: number) => boolean;
  getProcessStartTime?: (pid: number) => Promise<string | null>;
}

export interface ProcessLivenessSyncProbes {
  isProcessAlive?: (pid: number) => boolean;
  getProcessStartTime?: (pid: number) => string | null;
}

export function processIdentityOf(record: {
  pid: number;
  started?: unknown;
}): ProcessIdentity;
export function processIdentityOf(record: unknown): ProcessIdentity | null;
export function processIdentityOf(record: unknown): ProcessIdentity | null {
  if (typeof record !== "object" || record === null) return null;
  const { pid, started } = record as { pid?: unknown; started?: unknown };
  if (typeof pid !== "number") return null;
  return {
    pid,
    ...(typeof started === "string" && started.length > 0 ? { started } : {}),
  };
}

export async function isSameProcessRunning(
  identity: ProcessIdentity,
  probes?: ProcessLivenessProbes,
): Promise<boolean> {
  const checkAlive = probes?.isProcessAlive ?? isProcessAlive;
  if (!checkAlive(identity.pid)) return false;
  if (!identity.started) return true;
  const started = probes?.getProcessStartTime
    ? await probes.getProcessStartTime(identity.pid)
    : identity.pid === process.pid
      ? await getOwnProcessStartTime()
      : await getProcessStartTime(identity.pid);
  return started === null || started === identity.started;
}

export function isSameProcessRunningSync(
  identity: ProcessIdentity,
  probes?: ProcessLivenessSyncProbes,
): boolean {
  const checkAlive = probes?.isProcessAlive ?? isProcessAlive;
  if (!checkAlive(identity.pid)) return false;
  if (!identity.started) return true;
  const started = probes?.getProcessStartTime
    ? probes.getProcessStartTime(identity.pid)
    : identity.pid === process.pid
      ? getOwnProcessStartTimeSync()
      : getProcessStartTimeSync(identity.pid);
  return started === null || started === identity.started;
}

export function getProcessCommand(pid: number): string | null {
  if (process.platform === "win32") return null;
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf-8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

export function isPidReusedByNonLetta(
  pid: number,
  getCommand: (pid: number) => string | null = getProcessCommand,
): boolean {
  const command = pid === process.pid ? null : getCommand(pid);
  if (!command || /letta/i.test(command)) return false;
  const script = process.argv[1];
  if (script && command.includes(script)) return false;
  const argv0 = command.split(/\s+/)[0] ?? "";
  return basename(argv0) !== basename(process.execPath);
}
