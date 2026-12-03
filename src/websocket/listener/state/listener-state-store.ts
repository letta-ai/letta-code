import {
  GroupCommitJournal,
  type JournalIO,
} from "@/websocket/listener/state/group-commit-journal";
import { JournalLayout } from "@/websocket/listener/state/journal-layout";
import {
  AttachmentIntegrityError,
  attachmentFor,
  type CommitTicket,
  checkOp,
  INLINE_BYTES,
  isAttachment,
  JournalValues,
  type StateOp,
  type StateValue,
} from "@/websocket/listener/state/journal-values";
import { ProcessLease } from "@/websocket/listener/state/process-lease";
import {
  hasCode,
  listenerJournalDirectory,
} from "@/websocket/listener/state/state-files";

export interface StoreOptions {
  configRoot: string;
  serverUrl: string;
  leaseWaitMs?: number;
  initial?: (values: JournalValues) => Promise<StateOp[]>;
  io?: Partial<JournalIO>;
}

async function retryOnFull<T>(
  release: JournalIO["releaseReserve"],
  task: () => Promise<T>,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!hasCode(error, "ENOSPC") || !(await release?.(error))) throw error;
    return task();
  }
}

export class ListenerStateStore {
  private tables = new Map<string, Map<string, StateOp>>();
  private scopes = new Map<string, Map<string, Set<string>>>();
  private revisions = new Map<string, number>();
  private journal!: GroupCommitJournal;
  private closing?: Promise<void>;
  private reclaiming?: Promise<void>;
  private quarantined = new Set<StateOp>();
  private constructor(
    readonly lease: ProcessLease,
    readonly values: JournalValues,
    private releaseReserve: JournalIO["releaseReserve"],
  ) {}

  static open(options: StoreOptions): Promise<ListenerStateStore> {
    return retryOnFull(options.io?.releaseReserve, () =>
      ListenerStateStore.openOnce(options),
    );
  }

  retryOnFull<T>(task: () => Promise<T>): Promise<T> {
    return retryOnFull(this.releaseReserve, task);
  }

  private static async openOnce(
    options: StoreOptions,
  ): Promise<ListenerStateStore> {
    const root = await listenerJournalDirectory(
      options.configRoot,
      options.serverUrl,
    );
    const lease = await ProcessLease.acquire(root, options.leaseWaitMs);
    const store = new ListenerStateStore(
      lease,
      new JournalValues(root),
      options.io?.releaseReserve,
    );
    let layout: JournalLayout | undefined;
    try {
      layout = await JournalLayout.open(root, async () => {
        const rows = (await options.initial?.(store.values)) ?? [];
        await store.verifyAttachments(rows);
        return rows;
      });
      store.journal = await GroupCommitJournal.open(
        layout,
        lease,
        (ops, lsn) => store.install(ops, lsn),
        options.io,
      );
      await store.values.clean(
        await store.verifyAttachments(store.snapshot(), layout.wasActive),
      );
      await layout.activate();
      return store;
    } catch (error) {
      try {
        await store.values.close();
        if (store.journal) await store.journal.close();
        else await layout?.close();
      } finally {
        await lease.release();
      }
      throw error;
    }
  }

  private async verifyAttachments(
    rows: Iterable<StateOp>,
    recovering = false,
  ): Promise<Set<string>> {
    const refs = new Set<string>();
    const damaged = new Set<string>();
    for (const row of rows) {
      const { value } = row;
      if (!isAttachment(value)) continue;
      const identity = `${value.sha256}/${value.bytes}`;
      if (damaged.has(identity)) {
        this.quarantined.add(row);
        continue;
      }
      if (refs.has(value.sha256) && this.values.has(value)) continue;
      try {
        await this.values.verify(value);
      } catch (error) {
        if (!recovering || !(error instanceof AttachmentIntegrityError))
          throw error;
        damaged.add(identity);
        this.quarantined.add(row);
      }
      refs.add(value.sha256);
    }
    return refs;
  }

  private install(ops: readonly StateOp[], lsn: number): void {
    for (const item of ops) {
      const op = Object.isFrozen(item)
        ? item
        : Object.freeze({
            ...item,
            value: isAttachment(item.value)
              ? Object.freeze({ ...item.value })
              : item.value,
          });
      const table = this.tables.get(op.table) ?? new Map<string, StateOp>();
      const old = table.get(op.key);
      if (isAttachment(op.value)) this.values.retain(op.value);
      if (isAttachment(old?.value)) this.values.release(old.value, lsn);
      if (old && (old.scope !== op.scope || op.value === null)) {
        const index = this.scopes.get(old.scope);
        const keys = index?.get(op.table);
        keys?.delete(op.key);
        if (!keys?.size) index?.delete(op.table);
        if (!index?.size) this.scopes.delete(old.scope);
        this.revisions.set(old.scope, lsn);
      }
      if (op.value === null) {
        table.delete(op.key);
        if (!table.size) this.tables.delete(op.table);
      } else {
        table.set(op.key, op);
        this.tables.set(op.table, table);
        const index =
          this.scopes.get(op.scope) ?? new Map<string, Set<string>>();
        const keys = index.get(op.table) ?? new Set<string>();
        keys.add(op.key);
        index.set(op.table, keys);
        this.scopes.set(op.scope, index);
      }
      this.revisions.set(op.scope, lsn);
    }
  }

  assertReadable(): void {
    this.lease.assertHeld();
    this.journal.assertReadable();
  }

  get failed(): boolean {
    return this.journal.failed;
  }

  get revision(): number {
    return this.journal.revision;
  }
  read(table: string, key: string): StateOp | undefined {
    this.journal.assertReadable();
    const row = this.tables.get(table)?.get(key);
    return row && !this.quarantined.has(row) ? row : undefined;
  }
  *scope(table: string, scope: string): IterableIterator<StateOp> {
    this.journal.assertReadable();
    const rows = this.tables.get(table);
    for (const key of this.scopes.get(scope)?.get(table) ?? []) {
      const row = rows?.get(key);
      if (row && !this.quarantined.has(row)) yield row;
    }
  }
  *rows(table: string): IterableIterator<StateOp> {
    this.journal.assertReadable();
    for (const row of this.tables.get(table)?.values() ?? []) {
      if (!this.quarantined.has(row)) yield row;
    }
  }
  *quarantinedRows(): IterableIterator<StateOp> {
    this.journal.assertReadable();
    yield* this.quarantined;
  }
  canAdmit(scope: string, bytes = 0): boolean {
    return this.journal.canAdmit(scope, bytes);
  }
  private *snapshot(): IterableIterator<StateOp> {
    for (const table of this.tables.values()) yield* table.values();
  }

  apply(expectedRevision: number, ops: readonly StateOp[]): CommitTicket {
    if (expectedRevision !== this.revision)
      throw new Error("Listener state revision changed");
    if (!ops.length) throw new Error("Empty listener state transaction");
    let charge = 0;
    for (const op of ops) {
      checkOp(op);
      if (isAttachment(op.value) && !this.values.has(op.value))
        throw new Error("Unstaged listener state attachment");
      const existing = this.tables.get(op.table)?.get(op.key);
      if (existing && this.quarantined.has(existing))
        throw new Error("Quarantined listener state row");
      charge +=
        (typeof op.value === "string" ? Buffer.byteLength(op.value) : 96) +
        Buffer.byteLength(op.key) +
        Buffer.byteLength(op.scope) +
        Buffer.byteLength(op.table) +
        64;
    }
    const staging: Promise<unknown>[] = [];
    const changes = ops.map((op) =>
      Object.freeze({ ...op, value: this.stored(op.value, staging) }),
    );
    const staged = staging.length ? Promise.all(staging) : undefined;
    staged?.catch(() => {});
    const ticket = this.journal.append(changes, charge, staged);
    this.install(changes, ticket.lsn);
    this.journal.maybeCheckpoint();
    if (this.values.retiring) void this.reclaim();
    return ticket;
  }

  private stored(
    value: StateValue | null,
    staging: Promise<unknown>[],
  ): StateValue | null {
    if (isAttachment(value)) return Object.freeze({ ...value });
    if (value === null || Buffer.byteLength(value) <= INLINE_BYTES)
      return value;
    const bytes = Buffer.from(value);
    const attachment = attachmentFor(bytes);
    if (!this.values.has(attachment))
      staging.push(this.retryOnFull(() => this.values.store(bytes)));
    return attachment;
  }

  private reclaim(): Promise<void> {
    this.reclaiming ??= this.sweep()
      .catch(() => {})
      .finally(() => {
        this.reclaiming = undefined;
      });
    return this.reclaiming;
  }

  private async sweep(): Promise<void> {
    while (this.values.retiring) {
      const cut = this.journal.ticket(this.revision);
      await this.journal.durable(cut);
      await this.values.reclaim(cut.lsn);
    }
  }

  scopeTicket(scope: string): CommitTicket {
    return this.journal.ticket(this.revisions.get(scope) ?? 0);
  }
  durable(ticket: CommitTicket): Promise<void> {
    return this.journal.durable(ticket);
  }
  async checkpoint(): Promise<void> {
    await this.journal.checkpoint();
    await this.reclaiming;
  }
  close(): Promise<void> {
    if (!this.closing) {
      const staged = this.values.close();
      this.closing = this.journal
        .close()
        .finally(() => staged)
        .finally(() => this.reclaiming)
        .finally(() => this.lease.release());
    }
    return this.closing;
  }
}
