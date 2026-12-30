export const MAX_BASE64_READ_BYTES = 25 * 1024 * 1024;

export const WIRE_LIMITS = {
  FRAME_BYTES: 4 * 1024 * 1024,
  BASE64_REPLY_BYTES: 4 * Math.ceil(MAX_BASE64_READ_BYTES / 3) + 8192,
  TOTAL_BYTES: 64 * 1024 * 1024,
  TOTAL_FRAMES: 32 * 1024,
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
  deficit: number;
};

export class OutboundScheduler<T extends ScheduledFrame> {
  private lanes = new Map<string, Lane<T>>();
  private control = new Set<Lane<T>>();
  private data = new Set<Lane<T>>();
  private controlBurst = 0;
  private controlBytes = 0;
  private creditWaiters = new Set<() => void>();

  constructor(
    private readonly pairedQueue: () => OutboundScheduler<T> | undefined,
  ) {}

  onCredit(wake: () => void): () => void {
    this.creditWaiters.add(wake);
    return () => this.creditWaiters.delete(wake);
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

  fits(frame: T): boolean {
    const lane = this.lanes.get(frame.scope);
    const replaced = frame.coalesceKey
      ? lane?.snapshots.get(frame.coalesceKey)
      : undefined;
    const paired = this.pairedQueue();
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
      return false;
    return (
      this.ordinaryBytes + (paired?.ordinaryBytes ?? 0) + charge <=
        WIRE_LIMITS.TOTAL_BYTES - reservedBytes &&
      this.count + (paired?.count ?? 0) + count <=
        WIRE_LIMITS.TOTAL_FRAMES +
          (frame.control ? 64 : 0) +
          (frame.failure ? 8 : 0)
    );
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
        deficit: 0,
      };
      this.lanes.set(frame.scope, lane);
    }
    if (replaced) lane.frames.delete(replaced);
    lane.frames.add(frame);
    if (frame.coalesceKey) lane.snapshots.set(frame.coalesceKey, frame);
    const charge =
      (frame.largeFileReply ? 0 : frame.bytes) - (replaced?.bytes ?? 0);
    this.ordinaryBytes += charge;
    if (frame.largeFileReply) this.fileReplyBytes += frame.bytes;
    if (!replaced) this.count++;
    this.refresh(frame.scope);
    replaced?.drop();
    if (charge < 0) this.returnCredit();
    return true;
  }

  remove(frame: T): void {
    const lane = this.lanes.get(frame.scope);
    if (!lane?.frames.delete(frame)) return;
    if (frame.coalesceKey && lane.snapshots.get(frame.coalesceKey) === frame)
      lane.snapshots.delete(frame.coalesceKey);
    if (frame.largeFileReply) this.fileReplyBytes -= frame.bytes;
    else this.ordinaryBytes -= frame.bytes;
    this.count--;
    this.refresh(frame.scope);
    if (!lane.frames.size) this.lanes.delete(frame.scope);
    this.returnCredit();
  }

  private returnCredit(): void {
    this.notifyCredit();
    this.pairedQueue()?.notifyCredit();
  }

  private notifyCredit(): void {
    for (const wake of this.creditWaiters) wake();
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
