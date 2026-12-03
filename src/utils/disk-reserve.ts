import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
  statSync,
  unlinkSync,
} from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { execBounded } from "@/utils/bounded-process";
import {
  fileLockPermitPath,
  MAX_FILE_LOCK_PERMIT_RECORD_BYTES,
  tryAcquireFileLock,
} from "@/utils/file-lock";

export const DISK_RESERVE_BYTES = 512 * 1024 ** 2;

interface DiskSample {
  path: string;
  totalBytes: number;
  availableBytes: number;
}

const RELEASE_PENDING_FLAGS =
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);
const READ_LOCK_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

function lockRecordBuffer(info: Stats, dev: number): Buffer | null {
  return info.isFile() &&
    info.dev === dev &&
    info.nlink >= 2 &&
    info.size <= MAX_FILE_LOCK_PERMIT_RECORD_BYTES
    ? Buffer.alloc(info.size)
    : null;
}

function isLockPermit(permit: Stats, lock: Stats): boolean {
  return permit.isFile() && permit.dev === lock.dev && permit.ino === lock.ino;
}

function isReserveFile(file: Stats, dev: number): boolean {
  return file.isFile() && file.dev === dev && file.nlink === 1;
}

function isPendingFile(file: Stats, named: Stats, dev: number): boolean {
  return (
    isReserveFile(named, dev) &&
    file.ino === named.ino &&
    file.dev === named.dev
  );
}

function deviceSync(path: string): number {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info) return info.dev;
  const parent = dirname(path);
  if (parent === path) throw new Error("No device for reserve");
  return deviceSync(parent);
}

const deviceLookups = new Map<string, Promise<number>>();

function device(path: string): Promise<number> {
  const key = resolve(path);
  const pending = deviceLookups.get(key);
  if (pending) return pending;
  const result = stat(key)
    .then(
      (info) => info.dev,
      (error: NodeJS.ErrnoException) => {
        const parent = dirname(key);
        if (error.code !== "ENOENT" || key === parent) throw error;
        return device(parent);
      },
    )
    .finally(() => deviceLookups.delete(key));
  deviceLookups.set(key, result);
  return result;
}

export class DiskReserve {
  private controller = new AbortController();
  private creating?: { signal: AbortSignal; done: Promise<void> };
  private releasing?: Promise<boolean>;

  constructor(
    readonly path: string,
    readonly notify: () => void,
    private readonly bytes = DISK_RESERVE_BYTES,
  ) {}

  cancelCreation(): void {
    this.controller.abort();
    this.controller = new AbortController();
  }

  private notifyRelease(released: boolean): boolean {
    if (released) {
      try {
        this.notify();
      } catch {}
    }
    return released;
  }

  private releasePending(dev: number): boolean {
    const path = `${this.path}.pending`;
    const fd = openSync(path, RELEASE_PENDING_FLAGS);
    try {
      if (!isPendingFile(fstatSync(fd), lstatSync(path), dev)) return false;
      unlinkSync(path);
      ftruncateSync(fd, 0);
      return true;
    } finally {
      closeSync(fd);
    }
  }

  private revokePublicationSync(dev: number): void {
    const lock = `${this.path}.lock`;
    const fd = openSync(lock, READ_LOCK_FLAGS);
    try {
      const info = fstatSync(fd);
      const record = lockRecordBuffer(info, dev);
      if (
        record &&
        readSync(fd, record, 0, record.length, 0) === record.length
      ) {
        const permit = fileLockPermitPath(
          lock,
          JSON.parse(record.toString()).token,
        );
        if (isLockPermit(lstatSync(permit), info)) unlinkSync(permit);
      }
    } finally {
      closeSync(fd);
    }
  }

  private async revokePublication(dev: number): Promise<void> {
    const lock = `${this.path}.lock`;
    const file = await open(lock, READ_LOCK_FLAGS);
    try {
      const info = await file.stat();
      const record = lockRecordBuffer(info, dev);
      if (record && (await file.read(record)).bytesRead === record.length) {
        const permit = fileLockPermitPath(
          lock,
          JSON.parse(record.toString()).token,
        );
        if (isLockPermit(await lstat(permit), info)) await unlink(permit);
      }
    } finally {
      await file.close();
    }
  }

  release(writePath: string): boolean {
    try {
      const dev = deviceSync(writePath);
      if (dev !== deviceSync(dirname(this.path))) return false;
      this.cancelCreation();
      try {
        this.revokePublicationSync(dev);
      } catch {}
      let released = false;
      try {
        released = this.releasePending(dev);
      } catch {}
      try {
        if (isReserveFile(lstatSync(this.path), dev)) {
          unlinkSync(this.path);
          released = true;
        }
      } catch {}
      return this.notifyRelease(released);
    } catch {
      return false;
    }
  }

  async update(sample: DiskSample): Promise<boolean> {
    const used = 1 - sample.availableBytes / sample.totalBytes;
    const critical = used >= 0.95;
    if (
      !critical &&
      (used >= 0.9 ||
        sample.availableBytes - this.bytes <= sample.totalBytes * 0.1 ||
        sample.availableBytes - this.bytes < 1024 ** 3)
    )
      return false;
    const { signal } = this.controller;
    try {
      const [dev, reserveDevice] = await Promise.all([
        device(sample.path),
        device(dirname(this.path)),
      ]);
      if (dev !== reserveDevice) return false;
      if (critical && this.releasing) return this.releasing;
      if (signal.aborted) return false;
      if (critical) {
        this.cancelCreation();
        this.releasing = this.releaseForSample(
          dev,
          this.creating?.done,
        ).finally(() => {
          this.releasing = undefined;
        });
        return this.releasing;
      }
      if (this.releasing) await this.releasing;
      if (this.creating && this.creating.signal !== signal)
        await this.creating.done;
      if (signal.aborted) return false;
      this.creating ??= {
        signal,
        done: this.allocate(signal, dev)
          .catch(() => {})
          .finally(() => {
            this.creating = undefined;
          }),
      };
      await this.creating.done;
    } catch {}
    return false;
  }

  private async releaseForSample(
    dev: number,
    creator?: Promise<void>,
  ): Promise<boolean> {
    let released = false;
    const path = `${this.path}.pending`;
    await this.revokePublication(dev).catch(() => {});
    try {
      const file = await open(path, RELEASE_PENDING_FLAGS);
      try {
        if (isPendingFile(await file.stat(), await lstat(path), dev)) {
          await unlink(path);
          await file.truncate(0);
          released = true;
        }
      } finally {
        await file.close();
      }
    } catch {}
    try {
      if (isReserveFile(await lstat(this.path), dev)) {
        await unlink(this.path);
        released = true;
      }
    } catch {}
    await creator;
    return this.notifyRelease(released);
  }

  private async isAllocated(dev: number): Promise<boolean> {
    const info = await lstat(this.path).catch(() => null);
    return (
      info?.size === this.bytes &&
      isReserveFile(info, dev) &&
      (process.platform === "win32" || info.blocks * 512 >= this.bytes)
    );
  }

  private async allocate(signal: AbortSignal, dev: number): Promise<void> {
    if (await this.isAllocated(dev)) return;
    await mkdir(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    const publicationToken = randomUUID();
    const permit = fileLockPermitPath(lock, publicationToken);
    const unlock = await tryAcquireFileLock(lock, {
      timeoutMs: 0,
      reapOnlyDeadOwner: true,
      publicationToken,
    });
    if (!unlock) return;
    const pending = `${this.path}.pending`;
    try {
      await rm(pending, { force: true });
      if (signal.aborted || (await this.isAllocated(dev))) return;
      const file = await open(pending, "wx", 0o600);
      try {
        await lstat(permit);
        if (!isReserveFile(await file.stat(), dev)) return;
        await this.fill(file, signal);
        signal.throwIfAborted();
        await file.sync();
        const info = await file.stat();
        if (
          !isReserveFile(info, dev) ||
          info.size !== this.bytes ||
          (process.platform !== "win32" && info.blocks * 512 < this.bytes)
        )
          return;
      } finally {
        await file.close();
      }
      if (!signal.aborted) {
        await lstat(permit);
        await rename(pending, this.path);
      }
    } finally {
      try {
        await rm(pending, { force: true });
      } finally {
        await unlock();
      }
    }
  }

  private async fill(file: FileHandle, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (process.platform === "linux") {
      try {
        await execBounded(
          "fallocate",
          ["-l", String(this.bytes), "/proc/self/fd/0"],
          {
            cwd: dirname(this.path),
            stdin: file.fd,
            signal,
            timeoutMs: 10_000,
          },
        );
        const info = await file.stat();
        if (info.size === this.bytes && info.blocks * 512 >= this.bytes) return;
      } catch {
        signal.throwIfAborted();
      }
    }
    const chunk = await promisify(randomBytes)(Math.min(this.bytes, 1024 ** 2));
    for (let remaining = this.bytes; remaining > 0; ) {
      signal.throwIfAborted();
      if (process.platform !== "win32" && !(await file.stat()).nlink) return;
      const { bytesWritten } = await file.write(
        chunk,
        0,
        Math.min(remaining, chunk.length),
      );
      if (!bytesWritten) throw new Error("Reserve allocation made no progress");
      remaining -= bytesWritten;
    }
  }
}

let activeReserve: DiskReserve | null = null;

export function setDiskReserve(reserve: DiskReserve | null): void {
  if (activeReserve !== reserve) activeReserve?.cancelCreation();
  activeReserve = reserve;
}

export async function updateDiskReserve(sample: DiskSample): Promise<boolean> {
  return activeReserve?.update(sample) ?? false;
}

export function withDiskReserveRetry<T>(path: string, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (
      isManagedCloudRuntime() &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOSPC"
    ) {
      activeReserve?.release(path);
      return operation();
    }
    throw error;
  }
}

export function getDiskReserve(): DiskReserve | null {
  return activeReserve;
}
