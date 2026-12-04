import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, open, truncate } from "node:fs/promises";
import { join } from "node:path";
import {
  encodeCommit,
  encodeFrame,
  readFrame,
  readOpenFrame,
} from "@/websocket/listener/state/journal-frame";
import {
  checkOp,
  type StateOp,
} from "@/websocket/listener/state/journal-values";
import {
  appendCommit,
  hasCode,
  optionalBytes,
  publishExclusive,
  redirtyFilePrefix,
  syncDirectory,
  writeAt,
} from "@/websocket/listener/state/state-files";

export type Segment = { slot: number; id: string; base: number; epoch: number };
type Snapshot = { slot: number; lsn: number; hash: string; count: number };
export type Manifest = {
  version: 1;
  sequence: number;
  snapshot: Snapshot;
  active: Segment;
  sealed?: Segment & { end: number; lsn: number };
};
export type SnapshotCut = { lsn: number; rows: Iterable<StateOp> };
const READY = Buffer.from("listener-journal-v1");
const slotPath = (root: string, kind: string, slot: number) =>
  join(root, `${kind}-${slot}`);

function validNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validSegment(s: Segment): boolean {
  return Boolean(
    s &&
      (s.slot === 0 || s.slot === 1) &&
      typeof s.id === "string" &&
      validNumber(s.base) &&
      validNumber(s.epoch),
  );
}

function checkManifest(m: Manifest, sequence: number): void {
  if (
    m?.version !== 1 ||
    m.sequence !== sequence ||
    !validSegment(m.active) ||
    !m.snapshot ||
    ![0, 1].includes(m.snapshot.slot) ||
    !validNumber(m.snapshot.lsn) ||
    !validNumber(m.snapshot.count) ||
    !/^[a-f0-9]{64}$/.test(m.snapshot.hash) ||
    (m.sealed
      ? !validSegment(m.sealed) ||
        m.sealed.slot === m.active.slot ||
        m.sealed.base !== m.snapshot.lsn ||
        m.sealed.lsn !== m.active.base ||
        !validNumber(m.sealed.end)
      : m.active.base !== m.snapshot.lsn)
  ) {
    throw new Error("Invalid journal manifest");
  }
}

async function readManifest(
  file: FileHandle,
): Promise<{ current?: Manifest; offset: number; committed: boolean }> {
  let offset = 0,
    sequence = 0,
    committed = true,
    current: Manifest | undefined;
  for (;;) {
    const frame = await readOpenFrame(
      file,
      offset,
      sequence,
      (epoch, lsn, count) => {
        if (
          epoch !== 0 ||
          count > 1 ||
          lsn !== (count ? sequence + 1 : sequence)
        )
          throw new Error("Journal manifest sequence gap");
      },
    );
    if (frame === null) break;
    committed = frame.count === 0;
    if (!committed) {
      sequence++;
      current = JSON.parse(frame.body.toString());
      checkManifest(current as Manifest, sequence);
    }
    offset = frame.end;
  }
  return { current, offset, committed };
}

export async function writeSnapshot(
  root: string,
  slot: number,
  cut: SnapshotCut,
): Promise<Snapshot> {
  const file = await open(slotPath(root, "snapshot", slot), "r+");
  const hash = createHash("sha256");
  let offset = 0,
    count = 0;
  try {
    let batch: string[] = [],
      size = 0;
    async function flush() {
      if (!batch.length) return;
      const data = Buffer.from(`[${batch.join(",")}]`);
      const frame = encodeFrame(
        0,
        count - batch.length + 1,
        batch.length,
        data,
      );
      await writeAt(file, frame, offset);
      hash.update(frame);
      offset += frame.length;
      batch = [];
      size = 0;
    }
    for (const op of cut.rows) {
      const json = JSON.stringify(op);
      if (size + Buffer.byteLength(json) > 256 * 1024) await flush();
      batch.push(json);
      size += Buffer.byteLength(json);
      count++;
    }
    await flush();
    await file.truncate(offset);
    await file.sync();
    return { slot, lsn: cut.lsn, count, hash: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

export async function loadSnapshot(
  root: string,
  s: Snapshot,
  visit: (op: StateOp) => void,
): Promise<void> {
  const file = await open(slotPath(root, "snapshot", s.slot), "r");
  try {
    const hash = createHash("sha256");
    let count = 0,
      offset = 0;
    for (;;) {
      const frame = await readFrame(file, offset);
      if (frame === null) break;
      if (
        frame === "incomplete" ||
        frame.epoch !== 0 ||
        frame.count === 0 ||
        frame.lsn !== count + 1
      )
        throw new Error("Damaged sealed snapshot");
      const ops = JSON.parse(frame.body.toString());
      if (!Array.isArray(ops) || ops.length !== frame.count)
        throw new Error("Invalid snapshot count");
      hash.update(encodeFrame(frame.epoch, frame.lsn, frame.count, frame.body));
      for (const op of ops) {
        checkOp(op);
        visit(op);
      }
      count += ops.length;
      offset = frame.end;
    }
    if (count !== s.count || s.hash !== hash.digest("hex"))
      throw new Error("Snapshot verification failed");
  } finally {
    await file.close();
  }
}

async function resetSegment(
  root: string,
  slot: number,
  base: number,
  epoch: number,
): Promise<Segment> {
  const segment = { slot, base, epoch, id: randomUUID() };
  const file = await open(slotPath(root, "segment", slot), "r+");
  try {
    const head = encodeFrame(0, base, 1, Buffer.from(segment.id));
    await writeAt(file, head, 0);
    await file.truncate(head.length);
    await file.sync();
  } finally {
    await file.close();
  }
  return segment;
}

export async function openSegment(
  root: string,
  seg: Segment,
): Promise<{ file: FileHandle; offset: number }> {
  const file = await open(slotPath(root, "segment", seg.slot), "r+");
  try {
    const head = await readFrame(file, 0);
    if (
      !head ||
      head === "incomplete" ||
      head.epoch !== 0 ||
      head.count !== 1 ||
      head.lsn !== seg.base ||
      head.body.toString() !== seg.id
    )
      throw new Error("Journal segment does not match manifest");
    return { file, offset: head.end };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export class JournalLayout {
  private constructor(
    readonly root: string,
    private selector: FileHandle,
    private offset: number,
    public current: Manifest,
    readonly wasActive: boolean,
  ) {}

  static async open(
    root: string,
    initial: () => Promise<StateOp[]>,
    published = false,
  ): Promise<JournalLayout> {
    const ready = await optionalBytes(join(root, "ready"));
    if (ready && !ready.equals(READY))
      throw new Error("Invalid journal format marker");
    const authoritative = published || !!ready;
    if (!authoritative) {
      for (const name of [
        "snapshot-0",
        "snapshot-1",
        "segment-0",
        "segment-1",
        "manifest",
      ]) {
        const handle = await open(join(root, name), "a", 0o600);
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      await syncDirectory(root);
    }
    const selector = await open(join(root, "manifest"), "r+");
    try {
      if (!authoritative) await selector.truncate(0);
      const manifest = authoritative
        ? await readManifest(selector)
        : { current: undefined, offset: 0, committed: true };
      const { current } = manifest;
      let { offset } = manifest;
      if (current) {
        await redirtyFilePrefix(selector, offset);
        if (!manifest.committed)
          offset = await appendCommit(
            selector,
            offset,
            encodeCommit(0, current.sequence),
          );
      }
      if (!current && authoritative)
        throw new Error("Missing published journal manifest");
      let layout: JournalLayout;
      if (current)
        layout = new JournalLayout(root, selector, offset, current, true);
      else {
        const rows = await initial();
        const snapshot = await writeSnapshot(root, 0, { lsn: 0, rows });
        let i = 0;
        await loadSnapshot(root, snapshot, (op) => {
          if (JSON.stringify(op) !== JSON.stringify(rows[i++]))
            throw new Error("Imported row verification failed");
        });
        if (i !== rows.length) throw new Error("Imported row count mismatch");
        const active = await resetSegment(root, 0, 0, 0);
        const m: Manifest = { version: 1, sequence: 1, snapshot, active };
        layout = new JournalLayout(root, selector, offset, m, false);
        await layout.publish(m);
      }
      return layout;
    } catch (error) {
      await selector.close();
      throw error;
    }
  }

  async activate(): Promise<void> {
    const marker = join(this.root, "ready");
    if (!(await optionalBytes(marker))) await publishExclusive(marker, READY);
  }

  private async publish(m: Manifest): Promise<void> {
    const bytes = encodeFrame(0, m.sequence, 1, Buffer.from(JSON.stringify(m)));
    let end: number;
    try {
      await writeAt(this.selector, bytes, this.offset);
      await this.selector.sync();
      end = await appendCommit(
        this.selector,
        this.offset + bytes.length,
        encodeCommit(0, m.sequence),
      );
    } catch (error) {
      if (hasCode(error, "ENOSPC")) {
        try {
          await this.selector.truncate(this.offset);
          await this.selector.sync();
        } catch (rollback) {
          throw new Error("Cannot establish the prior journal selector", {
            cause: rollback,
          });
        }
      }
      throw error;
    }
    this.offset = end;
    this.current = m;
  }

  async rotate(lsn: number, end: number, epoch: number): Promise<void> {
    if (this.current.sealed)
      throw new Error("Journal checkpoint is unfinished");
    const active = await resetSegment(
      this.root,
      1 - this.current.active.slot,
      lsn,
      epoch,
    );
    await this.publish({
      ...this.current,
      sequence: this.current.sequence + 1,
      active,
      sealed: { ...this.current.active, end, lsn },
    });
  }

  async finishCheckpoint(cut: SnapshotCut): Promise<void> {
    if (!this.current.sealed || this.current.active.base !== cut.lsn)
      throw new Error("Journal checkpoint cut changed");
    const slot = 1 - this.current.snapshot.slot;
    try {
      const snapshot = await writeSnapshot(this.root, slot, cut);
      await loadSnapshot(this.root, snapshot, () => {});
      await this.publish({
        version: 1,
        sequence: this.current.sequence + 1,
        snapshot,
        active: this.current.active,
      });
    } catch (error) {
      if (hasCode(error, "ENOSPC"))
        await truncate(slotPath(this.root, "snapshot", slot), 0);
      throw error;
    }
  }

  close(): Promise<void> {
    return this.selector.close();
  }
}
