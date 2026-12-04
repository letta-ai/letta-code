import { channel } from "node:diagnostics_channel";
import type { FileHandle } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  type EncodedTransaction,
  encodeGroup,
  encodeTransaction,
  GROUP_BYTES,
} from "@/websocket/listener/state/journal-batch";
import {
  encodeCommit,
  readFrame,
  readOpenFrame,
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
import {
  appendCommit,
  hasCode,
  redirtyFilePrefix,
  retryOnFull,
  writeAt,
} from "@/websocket/listener/state/state-files";

export type JournalIO = {
  write: typeof writeAt;
  sync: (file: FileHandle) => Promise<void>;
  onFatal?: (error: Error) => void;
  releaseReserve?: (error: unknown) => Promise<boolean>;
};
const commitEvents = channel("letta.listener.journal.commit");

type Batch = {
  queuedAt: number;
  lsn: number;
  ops: readonly StateOp[];
  staged?: Promise<unknown>;
  encoded?: EncodedTransaction;
  charge: number;
  scopes: string[];
};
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
    lastEpoch = priorEpoch,
    committed = true;
  try {
    for (;;) {
      const validate = (writer: number, first: number, count: number) => {
        if (
          first !== (count ? lsn + 1 : lsn) ||
          writer < Math.max(1, segment.epoch, lastEpoch) ||
          writer > epoch
        )
          throw new Error("Journal sequence or epoch gap");
      };
      const frame = sealed
        ? await readFrame(file, offset, validate)
        : await readOpenFrame(file, offset, lsn, validate);
      if (frame === null) break;
      if (frame === "incomplete")
        throw new Error("Incomplete sealed journal segment");
      committed = frame.count === 0;
      if (!committed) {
        const transactions = JSON.parse(frame.body.toString());
        if (!Array.isArray(transactions) || transactions.length !== frame.count)
          throw new Error("Invalid journal batch");
        for (const ops of transactions) {
          if (!Array.isArray(ops) || !ops.length)
            throw new Error("Invalid journal transaction");
          for (const op of ops) checkOp(op);
          apply(ops, ++lsn);
        }
      }
      lastEpoch = frame.epoch;
      offset = frame.end;
    }
    if (sealed && (sealed.end !== offset || sealed.lsn !== lsn))
      throw new Error("Missing sealed journal data");
    if (!sealed) {
      await redirtyFilePrefix(file, offset);
      if (!committed)
        offset = await appendCommit(file, offset, encodeCommit(epoch, lsn));
    }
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
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs = 1000;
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
    }
    const result = await replaySegment(
      layout,
      layout.current.active,
      lease.owner.epoch,
      epoch,
      apply,
    );
    const journal = new GroupCommitJournal(
      layout,
      lease,
      { write: writeAt, sync: (file) => file.sync(), ...io },
      result.file,
      result.offset,
      result.lsn,
    );
    if (sealed) journal.retryCheckpoint();
    return journal;
  }

  get committedLsn(): number {
    return this.committed;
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

  canAdmit(scope: string, bytes: number): boolean {
    this.checkOpen();
    const charge = this.charges.get(scope);
    return (
      this.next - this.committed < MAX_PENDING &&
      this.queuedBytes + bytes < MAX_PENDING_BYTES &&
      (charge?.count ?? 0) < MAX_SCOPE_PENDING &&
      (charge?.bytes ?? 0) + bytes < MAX_SCOPE_BYTES
    );
  }

  assertReadable(): void {
    if (this.failure) throw this.failure;
  }

  append(
    ops: readonly StateOp[],
    charge: number,
    staged?: Promise<unknown>,
  ): CommitTicket {
    this.checkOpen();
    const scopes = [...new Set(ops.map((op) => op.scope).filter(Boolean))];
    if (!scopes.length) scopes.push("");
    if (!Number.isSafeInteger(this.next + 1))
      throw new Error("Listener journal sequence exhausted");
    const batch = {
      lsn: ++this.next,
      ops,
      charge,
      scopes,
      staged,
      queuedAt: commitEvents.hasSubscribers ? performance.now() : 0,
    };
    this.queuedBytes += charge;
    for (const scope of scopes) {
      const charge = this.charges.get(scope) ?? { bytes: 0, count: 0 };
      charge.bytes += batch.charge;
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
    try {
      await this.io.write(this.handle, bytes, this.offset);
    } catch (error) {
      if (!(await this.io.releaseReserve?.(error))) throw error;
      await this.io.write(this.handle, bytes, this.offset);
    }
    try {
      await this.io.sync(this.handle);
    } catch (error) {
      if (hasCode(error, "ENOSPC")) await this.io.releaseReserve?.(error);
      await this.io.write(this.handle, bytes, this.offset);
      await this.io.sync(this.handle);
    }
    this.offset += bytes.length;
  }

  private fail(reason: unknown): void {
    if (this.failure) return;
    clearTimeout(this.retryTimer);
    this.failure = reason instanceof Error ? reason : new Error(String(reason));
    for (const item of this.pending)
      if ("reject" in item) item.reject(this.failure);
    for (const waiter of this.waits.values()) waiter.reject(this.failure);
    this.waits.clear();
    this.pending = [];
    this.charges.clear();
    this.io.onFatal?.(this.failure);
  }

  private async flush(): Promise<void> {
    try {
      while (this.pending.length) {
        this.assertReadable();
        const first = this.pending[0];
        if (!first) break;
        if ("run" in first) {
          await first.run();
          this.pending.shift();
          continue;
        }
        const group: EncodedTransaction[] = [];
        const available = this.pending.length;
        let yieldAt = performance.now() + 2;
        let size = 2;
        for (let i = 0; i < available; i++) {
          const item = this.pending[i];
          if (!item || "run" in item) break;
          if (performance.now() >= yieldAt) {
            await yieldTurn();
            yieldAt = performance.now() + 2;
          }
          if (item.staged) await item.staged;
          item.encoded ??= await encodeTransaction(item.ops);
          const extra = item.encoded.bytes + (group.length ? 1 : 0);
          if (group.length && size + extra > GROUP_BYTES) break;
          size += extra;
          group.push(item.encoded);
        }
        const batches = this.pending.splice(0, group.length) as Batch[];
        const frame = await encodeGroup(
          this.lease.owner.epoch,
          first.lsn,
          group,
          size,
        );
        this.assertReadable();
        const started = commitEvents.hasSubscribers ? performance.now() : 0;
        await this.write(frame);
        const frameSynced = started ? performance.now() : 0;
        await this.write(
          encodeCommit(this.lease.owner.epoch, first.lsn + group.length - 1),
        );
        this.lease.assertHeld();
        this.assertReadable();
        if (started && commitEvents.hasSubscribers) {
          const finished = performance.now();
          commitEvents.publish({
            frameMs: frameSynced - started,
            markerMs: finished - frameSynced,
            ticketsMs: batches
              .filter((batch) => batch.queuedAt)
              .map((batch) => finished - batch.queuedAt),
          });
        }
        for (const batch of batches) {
          this.committed = batch.lsn;
          this.queuedBytes -= batch.charge;
          for (const scope of batch.scopes) {
            const charge = this.charges.get(scope);
            if (!charge) throw new Error("Missing journal backlog charge");
            charge.bytes -= batch.charge;
            if (--charge.count === 0) this.charges.delete(scope);
          }
          this.waits.get(batch.lsn)?.resolve();
          this.waits.delete(batch.lsn);
        }
      }
    } catch (error) {
      this.fail(error);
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
    await retryOnFull(this.io.releaseReserve, () =>
      this.layout.finishCheckpoint({ lsn: sealed.lsn, rows: rows() }),
    );
  }

  private retryCheckpoint(): void {
    if (this.stopped || this.failure || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.checkpoint().catch(() => {});
    }, this.retryMs);
    this.retryTimer.unref();
    this.retryMs = Math.min(60000, this.retryMs * 2);
  }

  maybeCheckpoint(): void {
    if (
      this.segmentBytes >= 8 * 1024 * 1024 &&
      !this.retryTimer &&
      !this.checkpointing
    )
      void this.checkpoint().catch(() => {});
  }

  private rotate(): Promise<void> {
    const cut = this.next;
    const rotated = Promise.withResolvers<void>();
    this.pending.push({
      reject: rotated.reject,
      run: async () => {
        try {
          await retryOnFull(this.io.releaseReserve, () =>
            this.layout.rotate(cut, this.offset, this.lease.owner.epoch),
          );
        } catch (error) {
          if (!hasCode(error, "ENOSPC")) throw error;
          rotated.reject(error);
          return;
        }
        const next = await openSegment(
          this.layout.root,
          this.layout.current.active,
        );
        const previous = this.handle;
        this.handle = next.file;
        await previous.close();
        this.offset = next.offset;
        rotated.resolve();
      },
    });
    this.schedule();
    return rotated.promise;
  }

  checkpoint(): Promise<void> {
    this.checkOpen();
    if (this.checkpointing) return this.checkpointing;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const rotated = this.layout.current.sealed
      ? Promise.resolve()
      : this.rotate();
    this.checkpointing = rotated
      .then(() => this.compactSealedSegment())
      .then(() => {
        this.retryMs = 1000;
      })
      .catch((error) => {
        if (hasCode(error, "ENOSPC")) this.retryCheckpoint();
        else this.fail(error);
        throw error;
      })
      .finally(() => {
        this.checkpointing = undefined;
      });
    return this.checkpointing;
  }

  close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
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
