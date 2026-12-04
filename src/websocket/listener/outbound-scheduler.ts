export const MAX_BASE64_READ_BYTES = 25 * 1024 * 1024;

export const WIRE_LIMITS = {
  MAX_QUEUED_FRAMES: 256,
  SCOPE_BYTES: 4 * 1024 * 1024,
  BASE64_REPLY_BYTES: 4 * Math.ceil(MAX_BASE64_READ_BYTES / 3) + 8192,
  TOTAL_BYTES: 32 * 1024 * 1024,
  TOTAL_FRAMES: 8192,
  CONTROL_RESERVE: 64 * 1024,
  FAILURE_RESERVE: 4096,
  QUANTUM: 32 * 1024,
  HIGH_WATERMARK_BUFFERED_BYTES: 512 * 1024,
  DRAIN_POLL_MS: 50,
  STALL_POLLS: 100,
  MAX_BACKPRESSURE_MS: 5000,
} as const;

export interface ScheduledFrame {
  scope: string;
  bytes: number;
  control: boolean;
  failure?: boolean;
  largeFileReply?: boolean;
  coalesceKey?: string;
  ready(): boolean;
  drop(): void;
}

type Lane<T> = {
  scope: string;
  frames: Set<T>;
  snapshots: Map<string, T>;
  bytes: number;
  deficit: number;
};

const sharedCredit = Symbol("shared credit");

export class OutboundScheduler<T extends ScheduledFrame> {
  private lanes = new Map<string, Lane<T>>();
  private control = new Set<Lane<T>>();
  private data = new Set<Lane<T>>();
  private controlBurst = 0;
  private controlBytes = 0;
  private overflow = new Set<string>();
  private creditWaiters = new Map<
    string | typeof sharedCredit,
    Set<() => void>
  >();

  constructor(
    private readonly pairedQueue: () => OutboundScheduler<T> | undefined,
  ) {}

  onCredit(frame: T, wake: () => void): () => void {
    const key =
      this.creditLimit(frame) === "shared" ? sharedCredit : frame.scope;
    let waiters = this.creditWaiters.get(key);
    if (!waiters) {
      waiters = new Set();
      this.creditWaiters.set(key, waiters);
    }
    waiters.add(wake);
    return () => {
      waiters.delete(wake);
      if (!waiters.size) this.creditWaiters.delete(key);
    };
  }

  firstOverflow(scope: string): boolean {
    if (this.overflow.has(scope)) return false;
    if (this.lanes.has(scope)) this.overflow.add(scope);
    return true;
  }
  count = 0;
  private ordinaryBytes = 0;
  private fileReplyBytes = 0;

  get bytes(): number {
    return this.ordinaryBytes + this.fileReplyBytes;
  }

  refresh(scope: string): void {
    const lane = this.lanes.get(scope);
    if (!lane) return;
    const head = lane.frames.values().next().value;
    const eligible = head?.ready();
    if (eligible && head?.control) this.control.add(lane);
    else this.control.delete(lane);
    if (eligible && !head?.control) this.data.add(lane);
    else this.data.delete(lane);
  }

  private creditLimit(frame: T): "scope" | "shared" | undefined {
    const lane = this.lanes.get(frame.scope);
    const replaced = frame.coalesceKey
      ? lane?.snapshots.get(frame.coalesceKey)
      : undefined;
    const paired = this.pairedQueue();
    const otherLane = paired?.lanes.get(frame.scope);
    const charge =
      (frame.largeFileReply ? 0 : frame.bytes) - (replaced?.bytes ?? 0);
    const count = replaced ? 0 : 1;
    const allowance =
      (frame.control ? WIRE_LIMITS.CONTROL_RESERVE : 0) +
      (frame.failure ? WIRE_LIMITS.FAILURE_RESERVE : 0);
    const reservedBytes =
      WIRE_LIMITS.CONTROL_RESERVE + WIRE_LIMITS.FAILURE_RESERVE - allowance;
    if (
      frame.largeFileReply &&
      this.fileReplyBytes + (paired?.fileReplyBytes ?? 0) + frame.bytes >
        WIRE_LIMITS.BASE64_REPLY_BYTES
    )
      return "shared";
    const fitsScope =
      (lane?.bytes ?? 0) + (otherLane?.bytes ?? 0) + charge <=
        WIRE_LIMITS.SCOPE_BYTES + allowance &&
      (lane?.frames.size ?? 0) + (otherLane?.frames.size ?? 0) + count <=
        WIRE_LIMITS.MAX_QUEUED_FRAMES +
          (frame.control ? 8 : 0) +
          (frame.failure ? 1 : 0);
    if (!fitsScope) return "scope";
    const fitsShared =
      this.ordinaryBytes + (paired?.ordinaryBytes ?? 0) + charge <=
        WIRE_LIMITS.TOTAL_BYTES - reservedBytes &&
      this.count + (paired?.count ?? 0) + count <=
        WIRE_LIMITS.TOTAL_FRAMES +
          (frame.control ? 64 : 0) +
          (frame.failure ? 8 : 0);
    return fitsShared ? undefined : "shared";
  }

  fits(frame: T): boolean {
    return this.creditLimit(frame) === undefined;
  }

  admit(frame: T): boolean {
    if (!this.fits(frame)) return false;
    let lane = this.lanes.get(frame.scope);
    const replaced = frame.coalesceKey
      ? lane?.snapshots.get(frame.coalesceKey)
      : undefined;
    if (!lane) {
      lane = {
        scope: frame.scope,
        frames: new Set(),
        snapshots: new Map(),
        bytes: 0,
        deficit: 0,
      };
      this.lanes.set(frame.scope, lane);
    }
    if (replaced) lane.frames.delete(replaced);
    lane.frames.add(frame);
    if (frame.coalesceKey) lane.snapshots.set(frame.coalesceKey, frame);
    const charge =
      (frame.largeFileReply ? 0 : frame.bytes) - (replaced?.bytes ?? 0);
    lane.bytes += charge;
    this.ordinaryBytes += charge;
    if (frame.largeFileReply) this.fileReplyBytes += frame.bytes;
    if (!replaced) this.count++;
    this.refresh(frame.scope);
    replaced?.drop();
    if (charge < 0) this.returnCredit(frame.scope);
    return true;
  }

  remove(frame: T): void {
    const lane = this.lanes.get(frame.scope);
    if (!lane?.frames.delete(frame)) return;
    if (frame.coalesceKey && lane.snapshots.get(frame.coalesceKey) === frame)
      lane.snapshots.delete(frame.coalesceKey);
    if (frame.largeFileReply) this.fileReplyBytes -= frame.bytes;
    else {
      this.ordinaryBytes -= frame.bytes;
      lane.bytes -= frame.bytes;
    }
    this.count--;
    this.refresh(frame.scope);
    if (!lane.frames.size) {
      this.lanes.delete(frame.scope);
      this.overflow.delete(frame.scope);
    }
    this.returnCredit(frame.scope);
  }

  private returnCredit(scope: string): void {
    this.notifyCredit(scope);
    this.pairedQueue()?.notifyCredit(scope);
  }

  private notifyCredit(scope: string): void {
    for (const wake of this.creditWaiters.get(scope) ?? []) wake();
    for (const wake of this.creditWaiters.get(sharedCredit) ?? []) wake();
  }

  next(): T | undefined {
    const ring =
      this.control.size &&
      ((this.controlBurst < 4 && this.controlBytes < 4 * WIRE_LIMITS.QUANTUM) ||
        !this.data.size)
        ? this.control
        : this.data;
    while (ring.size) {
      const lane = ring.values().next().value!;
      const frame = lane.frames.values().next().value!;
      if (lane.deficit < frame.bytes) {
        lane.deficit += WIRE_LIMITS.QUANTUM;
        ring.delete(lane);
        ring.add(lane);
        continue;
      }
      lane.deficit -= frame.bytes;
      this.controlBurst = frame.control ? this.controlBurst + 1 : 0;
      this.controlBytes = frame.control ? this.controlBytes + frame.bytes : 0;
      return frame;
    }
    return undefined;
  }

  get runnable(): boolean {
    return this.control.size + this.data.size > 0;
  }

  clear(): void {
    for (const lane of this.lanes.values()) {
      for (const frame of lane.frames) frame.drop();
    }
  }
}
