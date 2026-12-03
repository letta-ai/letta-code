import {
  GroupCommitJournal,
  type JournalIO,
} from "@/websocket/listener/state/group-commit-journal";
import { JournalLayout } from "@/websocket/listener/state/journal-layout";
import {
  type CommitTicket,
  checkOp,
  INLINE_BYTES,
  isAttachment,
  JournalValues,
  type StateOp,
} from "@/websocket/listener/state/journal-values";
import { ProcessLease } from "@/websocket/listener/state/process-lease";
import { listenerJournalDirectory } from "@/websocket/listener/state/state-files";

export interface StoreOptions {
  configRoot: string;
  serverUrl: string;
  initial?: (values: JournalValues) => Promise<StateOp[]>;
  io?: Partial<JournalIO>;
}

export class ListenerStateStore {
  private tables = new Map<string, Map<string, StateOp>>();
  private scopes = new Map<string, Map<string, Set<string>>>();
  private revisions = new Map<string, number>();
  private journal!: GroupCommitJournal;
  private closing?: Promise<void>;
  private checkpointing?: Promise<void>;
  private constructor(
    readonly lease: ProcessLease,
    readonly values: JournalValues,
  ) {}

  static async open(options: StoreOptions): Promise<ListenerStateStore> {
    const root = await listenerJournalDirectory(
      options.configRoot,
      options.serverUrl,
    );
    const lease = await ProcessLease.acquire(root);
    const store = new ListenerStateStore(lease, new JournalValues(root));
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
        () => store.snapshot(),
        options.io,
      );
      await store.values.clean(await store.verifyAttachments(store.snapshot()));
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
  ): Promise<Set<string>> {
    const refs = new Set<string>();
    for (const { value } of rows) {
      if (
        !isAttachment(value) ||
        (refs.has(value.sha256) && this.values.has(value))
      )
        continue;
      await this.values.verify(value);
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

  get failed(): boolean {
    return this.journal.failed;
  }

  get revision(): number {
    return this.journal.revision;
  }
  read(table: string, key: string): StateOp | undefined {
    return this.tables.get(table)?.get(key);
  }
  *scope(table: string, scope: string): IterableIterator<StateOp> {
    const rows = this.tables.get(table);
    for (const key of this.scopes.get(scope)?.get(table) ?? []) {
      const row = rows?.get(key);
      if (row) yield row;
    }
  }
  *rows(table: string): IterableIterator<StateOp> {
    yield* this.tables.get(table)?.values() ?? [];
  }
  private *snapshot(): IterableIterator<StateOp> {
    for (const table of this.tables.values()) yield* table.values();
  }

  apply(expectedRevision: number, ops: readonly StateOp[]): CommitTicket {
    if (expectedRevision !== this.revision)
      throw new Error("Listener state revision changed");
    if (!ops.length) throw new Error("Empty listener state transaction");
    const changes = ops.map((op) => {
      checkOp(op);
      if (isAttachment(op.value) && !this.values.has(op.value))
        throw new Error("Unstaged listener state attachment");
      if (
        typeof op.value === "string" &&
        Buffer.byteLength(op.value) > INLINE_BYTES
      )
        throw new Error("Stage large listener state values before admission");
      return Object.freeze({
        ...op,
        value: isAttachment(op.value)
          ? Object.freeze({ ...op.value })
          : op.value,
      });
    });
    const ticket = this.journal.append(changes);
    this.install(changes, ticket.lsn);
    if (this.journal.segmentBytes >= 8 * 1024 * 1024 && !this.checkpointing)
      void this.checkpoint().catch(() => {});
    return ticket;
  }

  scopeTicket(scope: string): CommitTicket {
    return this.journal.ticket(this.revisions.get(scope) ?? 0);
  }
  durable(ticket: CommitTicket): Promise<void> {
    return this.journal.durable(ticket);
  }
  checkpoint(): Promise<void> {
    this.checkpointing ??= this.journal.checkpoint().finally(() => {
      this.checkpointing = undefined;
    });
    return this.checkpointing;
  }
  close(): Promise<void> {
    if (!this.closing) {
      const staged = this.values.close();
      this.closing = this.journal
        .close()
        .finally(() => staged)
        .finally(() => this.lease.release());
    }
    return this.closing;
  }
}
