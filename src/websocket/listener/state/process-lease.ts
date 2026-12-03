import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  getDurableProcessStart,
  isSameProcessRunning,
} from "@/utils/process-liveness";
import {
  optionalBytes,
  publishExclusive,
} from "@/websocket/listener/state/state-files";

type Owner = { epoch: number; token: string; pid: number; started: string };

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

export class ProcessLease {
  private held = true;
  private releasing?: Promise<void>;
  private constructor(
    readonly directory: string,
    readonly owner: Readonly<Owner>,
  ) {}

  static async acquire(directory: string): Promise<ProcessLease> {
    const started = await getDurableProcessStart(process.pid);
    if (!started)
      throw new Error("Cannot determine listener process start time");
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
        if (
          !sealed &&
          (await isSameProcessRunning(prior, {
            getProcessStartTime: getDurableProcessStart,
          }))
        )
          throw new Error("Listener journal owner is still running");
      }
      epoch++;
      if (!Number.isSafeInteger(epoch))
        throw new Error("Listener lease epoch exhausted");
      const owner = Object.freeze({
        epoch,
        token: randomUUID(),
        pid: process.pid,
        started,
      });
      if (
        await publishExclusive(
          join(directory, `owner-${epoch}`),
          Buffer.from(JSON.stringify(owner)),
        )
      ) {
        return new ProcessLease(directory, owner);
      }
    }
  }

  assertHeld(): void {
    if (!this.held) throw new Error("Listener journal lease is closed");
  }

  release(): Promise<void> {
    this.held = false;
    this.releasing ??= this.seal();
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
