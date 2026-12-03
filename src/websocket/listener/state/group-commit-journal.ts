import type { FileHandle } from "node:fs/promises";
import {
  encodeFrame,
  readFrame,
} from "@/websocket/listener/state/journal-frame";
import {
  type JournalLayout,
  loadSnapshot,
  openSegment,
  type Segment,
} from "@/websocket/listener/state/journal-layout";
import {
  type CommitTicket,
  checkOp,
  type StateOp,
} from "@/websocket/listener/state/journal-values";
import type { ProcessLease } from "@/websocket/listener/state/process-lease";
import { readAt, writeAt } from "@/websocket/listener/state/state-files";

export type JournalIO = {
  write: typeof writeAt;
  sync: (file: FileHandle) => Promise<void>;
  releaseReserve?: (error: unknown) => Promise<boolean>;
};
type Batch = { lsn: number; bytes: Buffer; scopes: string[] };
type Barrier = { run: () => Promise<void>; reject: (reason: unknown) => void };
const MAX_PENDING_BYTES = 16 * 1024 * 1024,
  MAX_SCOPE_BYTES = 4 * 1024 * 1024,
  MAX_PENDING = 8192,
  MAX_SCOPE_PENDING = 512;

async function replaySegment(
  layout: JournalLayout,
  segment: Segment,
  epoch: number,
  priorEpoch: number,
  apply: (ops: StateOp[], lsn: number) => void,
  sealed?: { end: number; lsn: number },
) {
  const { file, offset: start } = await openSegment(layout.root, segment);
  let offset = start,
    lsn = segment.base,
    lastEpoch = priorEpoch;
  try {
    for (;;) {
      const frame = await readFrame(file, offset, (writer, first) => {
        if (
          first !== lsn + 1 ||
          writer < Math.max(1, segment.epoch, lastEpoch) ||
          writer > epoch
        )
          throw new Error("Journal sequence or epoch gap");
      });
      if (frame === null) break;
      if (frame === "incomplete") {
        if (sealed) throw new Error("Incomplete sealed journal segment");
        await file.truncate(offset);
        await file.sync();
        break;
      }
      const transactions = JSON.parse(frame.body.toString());
      if (!Array.isArray(transactions) || transactions.length !== frame.count)
        throw new Error("Invalid journal batch");
      for (const ops of transactions) {
        if (!Array.isArray(ops) || !ops.length)
          throw new Error("Invalid journal transaction");
        for (const op of ops) checkOp(op);
        apply(ops, ++lsn);
      }
      lastEpoch = frame.epoch;
      offset = frame.end;
    }
    if (sealed && (sealed.end !== offset || sealed.lsn !== lsn))
      throw new Error("Missing sealed journal data");
    if (!sealed) await file.sync();
    return { file, offset, lsn, lastEpoch };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export class GroupCommitJournal {
  private pending: (Batch | Barrier)[] = [];
  private queuedBytes = 0;
  private charges = new Map<string, { bytes: number; count: number }>();
  private flushing?: Promise<void>;
  private stopped = false;
  private failure?: Error;
  private waits = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  private committed: number;
  private next: number;
  private checkpointing?: Promise<void>;
  private closing?: Promise<void>;
  private constructor(
    private layout: JournalLayout,
    readonly lease: ProcessLease,
    private io: JournalIO,
    private handle: FileHandle,
    private offset: number,
    last: number,
  ) {
    this.committed = this.next = last;
  }

  static async open(
    layout: JournalLayout,
    lease: ProcessLease,
    apply: (ops: StateOp[], lsn: number) => void,
    snapshot: () => Iterable<StateOp>,
    io: Partial<JournalIO> = {},
  ): Promise<GroupCommitJournal> {
    await loadSnapshot(layout.root, layout.current.snapshot, (op) =>
      apply([op], layout.current.snapshot.lsn),
    );
    const sealed = layout.current.sealed;
    let epoch = 0;
    if (sealed) {
      const prior = await replaySegment(
        layout,
        sealed,
        lease.owner.epoch,
        0,
        apply,
        sealed,
      );
      await prior.file.close();
      epoch = prior.lastEpoch;
      await layout.finishCheckpoint({ lsn: sealed.lsn, rows: snapshot() });
    }
    const result = await replaySegment(
      layout,
      layout.current.active,
      lease.owner.epoch,
      epoch,
      apply,
    );
    return new GroupCommitJournal(
      layout,
      lease,
      { write: writeAt, sync: (file) => file.sync(), ...io },
      result.file,
      result.offset,
      result.lsn,
    );
  }

  get failed(): boolean {
    return this.failure !== undefined;
  }

  get revision(): number {
    return this.next;
  }
  get segmentBytes(): number {
    return this.offset;
  }
  ticket(lsn: number): CommitTicket {
    return Object.freeze({ epoch: this.lease.owner.epoch, lsn });
  }

  append(ops: readonly StateOp[]): CommitTicket {
    this.checkOpen();
    const bytes = Buffer.from(JSON.stringify(ops));
    const scopes = [...new Set(ops.map((op) => op.scope).filter(Boolean))];
    if (!scopes.length) scopes.push("");
    if (
      this.next - this.committed >= MAX_PENDING ||
      this.queuedBytes + bytes.length > MAX_PENDING_BYTES ||
      scopes.some((scope) => {
        const charge = this.charges.get(scope);
        return (
          (charge?.bytes ?? 0) + bytes.length > MAX_SCOPE_BYTES ||
          (charge?.count ?? 0) >= MAX_SCOPE_PENDING
        );
      })
    )
      throw new Error("Listener journal admission capacity exceeded");
    if (!Number.isSafeInteger(this.next + 1))
      throw new Error("Listener journal sequence exhausted");
    const batch = { lsn: ++this.next, bytes, scopes };
    this.queuedBytes += bytes.length;
    for (const scope of scopes) {
      const charge = this.charges.get(scope) ?? { bytes: 0, count: 0 };
      charge.bytes += bytes.length;
      charge.count++;
      this.charges.set(scope, charge);
    }
    this.pending.push(batch);
    this.schedule();
    return this.ticket(batch.lsn);
  }

  private checkOpen(): void {
    this.lease.assertHeld();
    if (this.failure) throw this.failure;
    if (this.stopped) throw new Error("Listener journal is closed");
  }

  async durable(ticket: CommitTicket): Promise<void> {
    this.checkOpen();
    if (
      ticket.epoch !== this.lease.owner.epoch ||
      !Number.isSafeInteger(ticket.lsn) ||
      ticket.lsn < 0 ||
      ticket.lsn > this.next
    )
      throw new Error("Invalid listener commit ticket");
    await this.wait(ticket.lsn);
    this.checkOpen();
  }

  private wait(lsn: number): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (lsn <= this.committed) return Promise.resolve();
    let waiter = this.waits.get(lsn);
    if (!waiter) {
      waiter = Promise.withResolvers<void>();
      this.waits.set(lsn, waiter);
    }
    return waiter.promise;
  }

  private schedule(): void {
    this.flushing ??= new Promise<void>((resolve) =>
      setImmediate(resolve),
    ).then(() => this.flush());
  }

  private async write(bytes: Buffer): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.io.write(this.handle, bytes, this.offset);
        try {
          await this.io.sync(this.handle);
        } catch (error) {
          if (
            !(await readAt(this.handle, bytes.length, this.offset)).equals(
              bytes,
            )
          )
            throw error;
          await this.io.sync(this.handle);
        }
        this.offset += bytes.length;
        return;
      } catch (error) {
        if (attempt || !(await this.io.releaseReserve?.(error))) throw error;
      }
    }
  }

  private async flush(): Promise<void> {
    let barrier: Barrier | undefined;
    try {
      while (this.pending.length) {
        if (this.failure) throw this.failure;
        const first = this.pending.shift();
        if (!first) break;
        if ("run" in first) {
          barrier = first;
          await barrier.run();
          barrier = undefined;
          continue;
        }
        const group = [first];
        let length = first.bytes.length;
        while (group.length < 32) {
          const item = this.pending[0];
          if (!item || "run" in item || length + item.bytes.length > 256 * 1024)
            break;
          this.pending.shift();
          group.push(item);
          length += item.bytes.length;
        }
        const data = Buffer.from(
          `[${group.map((b) => b.bytes.toString()).join(",")}]`,
        );
        await this.write(
          encodeFrame(this.lease.owner.epoch, first.lsn, group.length, data),
        );
        this.lease.assertHeld();
        if (this.failure) throw this.failure;
        for (const batch of group) {
          this.committed = batch.lsn;
          this.queuedBytes -= batch.bytes.length;
          for (const scope of batch.scopes) {
            const charge = this.charges.get(scope);
            if (!charge) throw new Error("Missing journal admission charge");
            charge.bytes -= batch.bytes.length;
            if (--charge.count === 0) this.charges.delete(scope);
          }
          this.waits.get(batch.lsn)?.resolve();
          this.waits.delete(batch.lsn);
        }
      }
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      barrier?.reject(error);
      for (const item of this.pending) if ("reject" in item) item.reject(error);
      for (const waiter of this.waits.values()) waiter.reject(error);
      this.waits.clear();
      this.pending = [];
      this.charges.clear();
    } finally {
      this.flushing = undefined;
    }
  }

  private async compactSealedSegment(): Promise<void> {
    const { sealed, snapshot } = this.layout.current;
    if (!sealed) throw new Error("Missing sealed checkpoint segment");
    const tables = new Map<string, Map<string, StateOp>>();
    const install = (op: StateOp) => {
      const table = tables.get(op.table) ?? new Map<string, StateOp>();
      if (op.value === null) table.delete(op.key);
      else {
        table.set(op.key, op);
        tables.set(op.table, table);
      }
    };
    await loadSnapshot(this.layout.root, snapshot, install);
    const replay = await replaySegment(
      this.layout,
      sealed,
      this.lease.owner.epoch,
      0,
      (ops) => ops.forEach(install),
      sealed,
    );
    await replay.file.close();
    function* rows() {
      for (const table of tables.values()) yield* table.values();
    }
    await this.layout.finishCheckpoint({ lsn: sealed.lsn, rows: rows() });
  }

  checkpoint(): Promise<void> {
    this.checkOpen();
    if (this.checkpointing) return this.checkpointing;
    const cut = this.next;
    const rotated = Promise.withResolvers<void>();
    this.pending.push({
      reject: rotated.reject,
      run: async () => {
        await this.layout.rotate(cut, this.offset, this.lease.owner.epoch);
        const next = await openSegment(
          this.layout.root,
          this.layout.current.active,
        );
        await this.handle.close();
        this.handle = next.file;
        this.offset = next.offset;
        rotated.resolve();
      },
    });
    this.schedule();
    this.checkpointing = rotated.promise
      .then(() => this.compactSealedSegment())
      .catch((error) => {
        this.failure =
          error instanceof Error ? error : new Error(String(error));
        throw error;
      })
      .finally(() => {
        this.checkpointing = undefined;
      });
    return this.checkpointing;
  }

  close(): Promise<void> {
    this.stopped = true;
    this.closing ??= this.finishClose();
    return this.closing;
  }

  private async finishClose(): Promise<void> {
    try {
      await Promise.allSettled([this.checkpointing, this.flushing]);
      if (this.failure) throw this.failure;
    } finally {
      try {
        await this.handle.close();
      } finally {
        await this.layout.close();
      }
    }
  }
}
