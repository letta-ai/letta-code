import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, threadId } from "node:worker_threads";
import {
  getDurableProcessStart,
  isProcessAlive,
  parseLinuxProcessStart,
} from "@/utils/process-liveness";
import {
  hasCode,
  optionalBytes,
  publishExclusive,
} from "@/websocket/listener/state/state-files";

type Owner = {
  epoch: number;
  token: string;
  pid: number;
  started: string;
  hostname?: string;
  start_ticks?: string;
  boot_id?: string;
  pid_ns_inode?: string;
  threadId?: number;
};

const LEASES_KEY = Symbol.for("@letta/listenerJournalLeases");
const leases = globalThis as typeof globalThis & {
  [LEASES_KEY]?: Set<string>;
};
leases[LEASES_KEY] ??= new Set<string>();
const activeTokens = leases[LEASES_KEY];
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function ownIdentity() {
  const started = await getDurableProcessStart(process.pid);
  if (!started) throw new Error("Cannot determine listener process start time");
  const identity = {
    pid: process.pid,
    started,
    hostname: hostname(),
    threadId,
  };
  if (process.platform !== "linux") return identity;
  const [bootId, namespace, status] = await Promise.all([
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    stat("/proc/self/ns/pid", { bigint: true }),
    readFile("/proc/self/status", "utf8"),
  ]);
  const visiblePid =
    /^NSpid:[^\S\n]*(.*)$/m.exec(status)?.[1]?.trim() ??
    (await readlink("/proc/self"));
  if (visiblePid !== String(process.pid))
    throw new Error(
      "Cannot verify listener PID namespace from this procfs mount",
    );
  const boot = bootId.trim();
  if (!BOOT_ID.test(boot) || !namespace.ino)
    throw new Error("Cannot identify listener PID namespace");
  return {
    ...identity,
    start_ticks: started,
    boot_id: boot,
    pid_ns_inode: String(namespace.ino),
  };
}

async function ownerStatus(prior: Owner, own: Omit<Owner, "token" | "epoch">) {
  if (!prior.hostname || prior.hostname !== own.hostname)
    return "indeterminate";
  if (Boolean(own.boot_id) !== Boolean(prior.boot_id)) return "indeterminate";
  if (own.boot_id) {
    if (
      typeof prior.boot_id !== "string" ||
      !BOOT_ID.test(prior.boot_id) ||
      typeof prior.pid_ns_inode !== "string" ||
      !/^[1-9]\d*$/.test(prior.pid_ns_inode) ||
      typeof prior.start_ticks !== "string" ||
      !/^\d+$/.test(prior.start_ticks) ||
      prior.started !== prior.start_ticks
    )
      return "indeterminate";
    if (prior.boot_id !== own.boot_id) return "dead";
    if (prior.pid_ns_inode !== own.pid_ns_inode) return "indeterminate";
  }
  if (prior.pid === own.pid && prior.started === own.started) {
    if (prior.threadId !== undefined && prior.threadId !== threadId)
      return "indeterminate";
    return activeTokens.has(prior.token) ? "live" : "dead";
  }
  if (!isProcessAlive(prior.pid)) return "dead";
  if (own.boot_id) {
    try {
      const info = await readFile(`/proc/${prior.pid}/stat`, "utf8");
      const ticks = parseLinuxProcessStart(info);
      if (!ticks) return "indeterminate";
      const state = info[info.lastIndexOf(")") + 2];
      return ticks !== prior.start_ticks || state === "Z" ? "dead" : "live";
    } catch (error) {
      return hasCode(error, "ENOENT") && !isProcessAlive(prior.pid)
        ? "dead"
        : "indeterminate";
    }
  }
  const started = await getDurableProcessStart(prior.pid);
  return started === null
    ? "indeterminate"
    : started === prior.started
      ? "live"
      : "dead";
}

function decodeOwner(bytes: Buffer, epoch: number): Owner {
  const record = JSON.parse(bytes.toString()) as Owner;
  if (
    record?.epoch !== epoch ||
    typeof record.token !== "string" ||
    !record.token ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    !record.started ||
    typeof record.started !== "string"
  ) {
    throw new Error("Invalid listener journal owner");
  }
  return record;
}

const leaseContention = channel("letta.listener.lease.wait");
export class ProcessLease {
  private held = true;
  private releasing?: Promise<void>;
  private readonly handOff = (): void => {
    void this.release().catch(() => {});
  };
  private constructor(
    readonly directory: string,
    readonly owner: Readonly<Owner>,
  ) {
    if (!isMainThread) process.once("beforeExit", this.handOff);
  }

  static async acquire(
    directory: string,
    waitMs = 10_000,
  ): Promise<ProcessLease> {
    if (!Number.isFinite(waitMs) || waitMs < 0)
      throw new RangeError("Invalid listener lease wait");
    const identity = await ownIdentity();
    const deadline = performance.now() + waitMs;
    const bytes = await optionalBytes(join(directory, "epoch-floor"));
    const floor = bytes ? Number(bytes.toString()) : 0;
    if (!Number.isSafeInteger(floor) || floor < 0)
      throw new Error("Invalid listener epoch floor");
    const files = await readdir(directory);
    const epochs = files.flatMap(
      (name) => /^owner-([1-9]\d*)$/.exec(name)?.slice(1).map(Number) ?? [],
    );
    let epoch = epochs.reduce((latest, next) => Math.max(latest, next), 0);
    for (;;) {
      if (epoch > 0) {
        const path = join(directory, `owner-${epoch}`);
        const bytes = await optionalBytes(path);
        if (!bytes) throw new Error("Missing listener journal owner");
        const prior = decodeOwner(bytes, epoch);
        const sealed = await optionalBytes(`${path}.sealed`);
        if (sealed && !sealed.equals(bytes))
          throw new Error("Invalid listener lease seal");
        if (!sealed) {
          const status = await ownerStatus(prior, identity);
          if (status === "indeterminate")
            throw new Error("Cannot verify listener journal owner identity");
          if (status === "live") {
            const remaining = deadline - performance.now();
            if (remaining <= 0)
              throw new Error("Listener journal owner is still running");
            if (leaseContention.hasSubscribers)
              leaseContention.publish(directory);
            await delay(Math.min(50, remaining));
            continue;
          }
        }
      }
      epoch = Math.max(epoch, floor) + 1;
      if (!Number.isSafeInteger(epoch))
        throw new Error("Listener lease epoch exhausted");
      const owner = Object.freeze({
        epoch,
        token: randomUUID(),
        ...identity,
      });
      activeTokens.add(owner.token);
      try {
        if (
          await publishExclusive(
            join(directory, `owner-${epoch}`),
            Buffer.from(JSON.stringify(owner)),
          )
        ) {
          return new ProcessLease(directory, owner);
        }
      } catch (error) {
        activeTokens.delete(owner.token);
        throw error;
      }
      activeTokens.delete(owner.token);
    }
  }

  get isHeld(): boolean {
    return this.held;
  }

  assertHeld(): void {
    if (!this.held) throw new Error("Listener journal lease is closed");
  }

  release(): Promise<void> {
    this.held = false;
    process.off("beforeExit", this.handOff);
    this.releasing ??= this.seal().finally(() =>
      activeTokens.delete(this.owner.token),
    );
    return this.releasing;
  }

  private async seal(): Promise<void> {
    const path = join(this.directory, `owner-${this.owner.epoch}`);
    const bytes = Buffer.from(JSON.stringify(this.owner));
    if (!(await optionalBytes(path))?.equals(bytes))
      throw new Error("Listener journal owner changed");
    if (
      !(await publishExclusive(`${path}.sealed`, bytes)) &&
      !(await optionalBytes(`${path}.sealed`))?.equals(bytes)
    ) {
      throw new Error("Listener journal belongs to another owner");
    }
  }
}
