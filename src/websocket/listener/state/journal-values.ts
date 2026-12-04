import { createHash, randomUUID } from "node:crypto";
import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  CHUNK_BYTES,
  encodeChunks,
  jsonParts,
  stringParts,
} from "@/websocket/listener/state/journal-json";
import {
  digest,
  durableDirectory,
  hasCode,
  readAt,
  replaceFile,
  writeAt,
} from "@/websocket/listener/state/state-files";

export type Attachment = Readonly<{ sha256: string; bytes: number }>;
export type StateValue = string | Attachment;
export type StateOp = Readonly<{
  table: string;
  key: string;
  scope: string;
  value: StateValue | null;
}>;
export type CommitTicket = Readonly<{ epoch: number; lsn: number }>;
export const INLINE_BYTES = 64 * 1024;

export function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const ref = value as Attachment;
  return (
    typeof ref.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(ref.sha256) &&
    Number.isSafeInteger(ref.bytes) &&
    ref.bytes > 0
  );
}

export function checkOp(value: unknown): asserts value is StateOp {
  const op = value as StateOp;
  if (
    !op ||
    typeof op.table !== "string" ||
    !op.table ||
    typeof op.key !== "string" ||
    typeof op.scope !== "string" ||
    (op.value !== null &&
      typeof op.value !== "string" &&
      !isAttachment(op.value))
  ) {
    throw new Error("Invalid listener state operation");
  }
}

export class AttachmentIntegrityError extends Error {}

export function attachmentFor(bytes: Buffer): Attachment {
  return Object.freeze({ sha256: digest(bytes), bytes: bytes.length });
}

export class JournalValues {
  private closed = false;
  private stages = new Set<Promise<StateValue>>();
  private verified = new Map<string, number>();
  private references = new Map<string, number>();
  private retired = new Map<string, number>();
  private publishing: Promise<unknown> = Promise.resolve();
  readonly directory: string;
  has(ref: Attachment): boolean {
    return this.verified.get(ref.sha256) === ref.bytes;
  }
  constructor(root: string) {
    this.directory = join(root, "attachments");
  }

  prepare(text: string): Promise<StateValue> {
    return this.stage(encodeChunks(stringParts(text)), Infinity);
  }

  prepareJson(
    value: unknown,
    maxBytes: number,
    retain = false,
  ): Promise<StateValue> {
    return this.stage(encodeChunks(jsonParts(value)), maxBytes, retain);
  }

  store(bytes: Buffer): Promise<StateValue> {
    return this.stage([bytes].values(), Infinity);
  }

  close(): Promise<unknown> {
    this.closed = true;
    return Promise.allSettled(this.stages);
  }

  get retiring(): boolean {
    return this.retired.size > 0;
  }

  retain(ref: Attachment): void {
    const count = this.references.get(ref.sha256) ?? 0;
    this.references.set(ref.sha256, count + 1);
    this.retired.delete(ref.sha256);
  }

  release(ref: Attachment, lsn: number): boolean {
    const count = (this.references.get(ref.sha256) ?? 0) - 1;
    if (count > 0) {
      this.references.set(ref.sha256, count);
      return true;
    }
    this.references.delete(ref.sha256);
    this.retired.set(ref.sha256, lsn);
    return false;
  }

  async reclaim(durableLsn: number): Promise<void> {
    for (const [name, lsn] of [...this.retired]) {
      if (lsn > durableLsn) continue;
      await this.exclusive(async () => {
        if (this.retired.get(name) !== lsn) return;
        this.verified.delete(name);
        await rm(join(this.directory, name), { force: true });
        if (this.retired.get(name) === lsn) this.retired.delete(name);
      });
    }
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.publishing.then(task);
    this.publishing = run.catch(() => {});
    return run;
  }

  private stage(
    chunks: Iterator<Buffer>,
    maxBytes: number,
    retain = false,
  ): Promise<StateValue> {
    if (this.closed)
      return Promise.reject(new Error("Journal attachment staging is closed"));
    const task = this.write(chunks, maxBytes, retain);
    this.stages.add(task);
    return task.finally(() => {
      this.stages.delete(task);
    });
  }

  private async write(
    chunks: Iterator<Buffer>,
    maxBytes: number,
    retain = false,
  ): Promise<StateValue> {
    const first = chunks.next();
    if (first.done) return "";
    let size = first.value.length;
    if (size > maxBytes)
      throw new Error("Listener attachment exceeds its size limit");
    let next = chunks.next();
    if (next.done && size <= INLINE_BYTES) return first.value.toString();
    await durableDirectory(this.directory);
    const temp = join(this.directory, `.stage-${randomUUID()}`);
    const file = await open(temp, "wx+", 0o600);
    try {
      let ref: Attachment;
      try {
        const hash = createHash("sha256").update(first.value);
        await writeAt(file, first.value, 0);
        while (!next.done) {
          const chunk = next.value;
          if (size + chunk.length > maxBytes)
            throw new Error("Listener attachment exceeds its size limit");
          hash.update(chunk);
          await writeAt(file, chunk, size);
          size += chunk.length;
          next = chunks.next();
        }
        await file.sync();
        ref = Object.freeze({ sha256: hash.digest("hex"), bytes: size });
      } finally {
        await file.close();
      }
      const { sha256, bytes } = ref;
      await this.exclusive(async () => {
        await replaceFile(temp, join(this.directory, sha256));
        this.verified.set(sha256, bytes);
        if (retain) this.retain(ref);
        else this.retired.delete(sha256);
      });
      return ref;
    } finally {
      await rm(temp, { force: true });
    }
  }

  async read(value: StateValue): Promise<string> {
    if (typeof value === "string") return value;
    const parts: Buffer[] = [];
    await this.verify(value, parts);
    return Buffer.concat(parts).toString("utf8");
  }

  async verify(value: Attachment, parts?: Buffer[]): Promise<void> {
    if (!isAttachment(value))
      throw new Error("Invalid journal attachment reference");
    const file = await open(join(this.directory, value.sha256), "r").catch(
      (error) => {
        if (hasCode(error, "ENOENT"))
          throw new AttachmentIntegrityError("Missing journal attachment", {
            cause: error,
          });
        throw error;
      },
    );
    try {
      const hash = createHash("sha256");
      let offset = 0;
      while (offset < value.bytes) {
        const size = Math.min(CHUNK_BYTES, value.bytes - offset);
        const bytes = await readAt(file, size, offset);
        if (bytes.length !== size) break;
        hash.update(bytes);
        parts?.push(bytes);
        offset += size;
      }
      if (offset !== value.bytes || (await file.stat()).size !== value.bytes)
        throw new AttachmentIntegrityError(
          "Incorrect journal attachment length",
        );
      if (hash.digest("hex") !== value.sha256)
        throw new AttachmentIntegrityError(
          "Invalid journal attachment checksum",
        );
      this.verified.set(value.sha256, value.bytes);
    } finally {
      await file.close();
    }
  }

  async clean(referenced: ReadonlySet<string>): Promise<void> {
    this.retired.clear();
    await durableDirectory(this.directory);
    for (const name of await readdir(this.directory)) {
      if (
        (name.startsWith(".stage-") || /^[a-f0-9]{64}$/.test(name)) &&
        !referenced.has(name)
      )
        await rm(join(this.directory, name));
    }
  }
}
