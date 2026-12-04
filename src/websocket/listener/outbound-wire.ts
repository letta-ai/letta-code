import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { debugWarn, isDebugEnabled } from "@/utils/debug";
import {
  getOutboundOwner,
  isOutboundOwnerClosed,
  joinOutboundOrder,
  subscribeOutboundGate,
} from "./outbound-order";
import {
  OutboundScheduler,
  type ScheduledFrame,
  WIRE_LIMITS,
} from "./outbound-scheduler";
import {
  getListenerTransportKind,
  isListenerTransportOpen,
  type ListenerTransport,
} from "./transport";

export const OUTBOUND_QUEUE_LIMITS = WIRE_LIMITS;
export type OutboundFrameClass = "critical" | "status";
export interface OutboundFrame {
  typeLabel: string;
  frameClass: OutboundFrameClass;
  scope?: string;
  bytes?: number;
  control?: boolean;
  failure?: boolean;
  disconnectOnOverflow?: boolean;
  ready?: Promise<boolean | void>;
  coalesceKey?: string;
  build(): { payload: string; perfKey: string; onSent?: () => void } | null;
  onSendError?(error: unknown): void;
  onDropped?(): void;
  onOverflow?(): void;
  onGateRejected?(): void;
}

export type OutboundFrameSettlement = "sent" | "dropped";
export interface OutboundFrameReceipt {
  settlement: Promise<OutboundFrameSettlement>;
  accepted: boolean;
  sent: boolean;
  cancel(): void;
  writable?: () => boolean;
  onCredit?: (wake: () => void) => () => void;
}
type Entry = ScheduledFrame & {
  frame: OutboundFrame;
  sent(onSent?: () => void): void;
};
const MIN_DRAIN_BYTES_PER_SECOND = 512 * 1024;
function stallPollLimit(buffered: number): number {
  const { STALL_POLLS, DRAIN_POLL_MS, BASE64_REPLY_BYTES } = WIRE_LIMITS;
  const bytesPerPoll = (MIN_DRAIN_BYTES_PER_SECOND * DRAIN_POLL_MS) / 1000;
  return Math.max(
    STALL_POLLS,
    Math.ceil(Math.min(buffered, BASE64_REPLY_BYTES) / bytesPerPoll),
  );
}

class WireWriter {
  queue: OutboundScheduler<Entry> = new OutboundScheduler<Entry>(() => {
    const owner = getOutboundOwner(this.transport);
    if (!owner?.streamWriter || owner.streamWriter === owner.writer)
      return undefined;
    const paired =
      owner.writer === this.transport ? owner.streamWriter : owner.writer;
    return writers.get(paired)?.queue;
  });
  killed = false;
  draining = false;
  timer?: ReturnType<typeof setTimeout>;
  immediate?: ReturnType<typeof setImmediate>;
  previousBuffered = 0;
  stalledPolls = 0;

  constructor(readonly transport: ListenerTransport) {}

  close(): void {
    this.killed = true;
    clearTimeout(this.timer);
    clearImmediate(this.immediate);
    this.queue.clear();
  }

  remove(entry: Entry): void {
    this.queue.remove(entry);
    if (!this.queue.count) this.timer?.unref?.();
  }

  terminate(reason: string): void {
    this.close();
    recordOutboundQueuePerf("queue:killed", 1);
    debugWarn("Listen Wire", `Terminating stalled transport (${reason})`);
    if (getListenerTransportKind(this.transport) === "websocket") {
      const ws = this.transport as { terminate?(): void; close?(): void };
      try {
        ws.terminate ? ws.terminate() : ws.close?.();
      } catch {}
    }
  }

  private poll(): void {
    if (this.timer) {
      if (this.queue.count) this.timer.ref?.();
      return;
    }
    this.previousBuffered = this.transport.bufferedAmount;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const buffered = this.transport.bufferedAmount;
      this.stalledPolls =
        buffered >= WIRE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES &&
        buffered >= this.previousBuffered
          ? this.stalledPolls + 1
          : 0;
      if (this.stalledPolls >= stallPollLimit(buffered))
        this.terminate("no socket write progress");
      else this.drain();
    }, WIRE_LIMITS.DRAIN_POLL_MS);
    if (!this.queue.count) this.timer.unref?.();
  }

  drain(): void {
    if (this.draining || this.killed || this.immediate) return;
    this.draining = true;
    try {
      if (
        !isListenerTransportOpen(this.transport) ||
        isOutboundOwnerClosed(this.transport)
      ) {
        this.close();
        return;
      }
      for (let n = 0; n < 32; n++) {
        const buffered = this.transport.bufferedAmount;
        if (buffered >= WIRE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES) {
          this.poll();
          return;
        }
        this.stalledPolls = 0;
        const entry = this.queue.next();
        if (!entry) return;
        const start = PERF_ENABLED ? performance.now() : 0;
        let built: ReturnType<OutboundFrame["build"]>;
        try {
          built = entry.frame.build();
        } catch (error) {
          entry.drop();
          entry.frame.onSendError?.(error);
          continue;
        }
        if (!built) {
          entry.drop();
          continue;
        }
        const sendStart = PERF_ENABLED ? performance.now() : 0;
        try {
          this.transport.send(built.payload);
        } catch (error) {
          this.terminate("socket write failed");
          entry.frame.onSendError?.(error);
          return;
        }
        if (PERF_ENABLED)
          recordWirePerfSample(built.perfKey, {
            bytes: Buffer.byteLength(built.payload),
            stringifyMs: sendStart - start,
            sendMs: performance.now() - sendStart,
            bufferedBefore: buffered,
            bufferedAfter: this.transport.bufferedAmount,
          });
        entry.sent(built.onSent);
      }
      if (
        this.transport.bufferedAmount >=
        WIRE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES
      )
        this.poll();
      else if (this.queue.runnable) {
        this.immediate = setImmediate(() => {
          this.immediate = undefined;
          this.drain();
        });
      }
    } finally {
      this.draining = false;
    }
  }
}

const writers = new WeakMap<ListenerTransport, WireWriter>();
export function enqueueOutboundFrame(
  transport: ListenerTransport,
  frame: OutboundFrame,
): OutboundFrameReceipt {
  let writer = writers.get(transport);
  if (!writer) {
    writer = new WireWriter(transport);
    writers.set(transport, writer);
  }
  const scope = frame.scope ?? "";
  let resolve!: (value: OutboundFrameSettlement) => void;
  const settlement = new Promise<OutboundFrameSettlement>((r) => {
    resolve = r;
  });
  let state: OutboundFrameSettlement | undefined;
  let gateOpen = !frame.ready;
  const wake = () => {
    writer.queue.refresh(scope);
    writer.drain();
  };
  const order = joinOutboundOrder(transport, scope, wake);
  let unwatch: (() => void) | undefined;
  const settle = (result: OutboundFrameSettlement, onSent?: () => void) => {
    if (state) return;
    state = result;
    unwatch?.();
    const wakeNext = order.leave();
    writer.remove(entry);
    resolve(result);
    try {
      if (result === "dropped") frame.onDropped?.();
      else onSent?.();
    } finally {
      wakeNext?.();
    }
  };
  const entry: Entry = {
    frame,
    scope,
    control: frame.control === true,
    largeFileReply:
      frame.control &&
      frame.typeLabel === "read_file_response" &&
      (frame.bytes ?? 0) > WIRE_LIMITS.SCOPE_BYTES,
    failure: frame.failure,
    bytes: Math.max(1, frame.bytes ?? 1),
    coalesceKey: frame.frameClass === "status" ? frame.coalesceKey : undefined,
    ready: () => gateOpen && order.ready(),
    drop: () => settle("dropped"),
    sent: (notify) => settle("sent", notify),
  };
  const admitted = !writer.killed && writer.queue.admit(entry);
  if (!admitted) {
    entry.drop();
    if (!writer.killed) {
      if (frame.disconnectOnOverflow)
        writer.terminate("outbound queue capacity exceeded");
      else if (frame.onOverflow && writer.queue.firstOverflow(scope))
        frame.onOverflow();
      frame.onSendError?.(new Error("Outbound scope queue capacity exceeded"));
    }
  } else {
    if (frame.ready && !state)
      unwatch = subscribeOutboundGate(frame.ready, (ok) => {
        if (state) return;
        if (!ok) {
          try {
            frame.onGateRejected?.();
          } finally {
            entry.drop();
          }
        } else {
          gateOpen = true;
          wake();
        }
      });
    writer.drain();
  }
  return {
    accepted: admitted && state !== "dropped",
    sent: state === "sent",
    settlement,
    cancel: entry.drop,
    ...(!admitted && !writer.killed
      ? {
          writable: () => !writer.killed && writer.queue.fits(entry),
          onCredit: (wake: () => void) => writer.queue.onCredit(entry, wake),
        }
      : {}),
  };
}

export function getOutboundQueueStats(transport: ListenerTransport) {
  const writer = writers.get(transport);
  return {
    queuedFrames: writer?.queue.count ?? 0,
    queuedBytes: writer?.queue.bytes ?? 0,
    killed: writer?.killed ?? false,
  };
}

export function closeOutboundTransportQueue(
  transport: ListenerTransport,
): void {
  writers.get(transport)?.close();
}

const PERF_FLUSH_INTERVAL_MS = 1_000;
const PERF_ENV_VALUES = new Set(["1", "true", "yes"]);
const PERF_ENABLED = PERF_ENV_VALUES.has(
  (process.env.LETTA_LISTENER_PERF ?? "").toLowerCase(),
);
const PERF_FILE = process.env.LETTA_LISTENER_PERF_FILE?.trim() || null;

type WirePerfBucket = {
  count: number;
  bytes: number;
  stringifyMs: number;
  sendMs: number;
  maxBufferedBefore: number;
  maxBufferedAfter: number;
};

const wirePerfBuckets = new Map<string, WirePerfBucket>();
let wirePerfFlushTimer: ReturnType<typeof setTimeout> | null = null;
let wirePerfWindowStartedAt = 0;
let wirePerfFileDirEnsured: string | null = null;
let wirePerfFileWarningEmitted = false;

function scheduleWirePerfFlush(): void {
  if (wirePerfFlushTimer) {
    return;
  }
  wirePerfFlushTimer = setTimeout(() => {
    wirePerfFlushTimer = null;
    flushWirePerfTelemetry();
  }, PERF_FLUSH_INTERVAL_MS);
  (wirePerfFlushTimer as { unref?: () => void }).unref?.();
}

function recordWirePerfSample(
  key: string,
  sample: {
    bytes: number;
    stringifyMs: number;
    sendMs: number;
    bufferedBefore: number;
    bufferedAfter: number;
  },
): void {
  if (wirePerfWindowStartedAt === 0) {
    wirePerfWindowStartedAt = Date.now();
  }
  const bucket = wirePerfBuckets.get(key) ?? {
    count: 0,
    bytes: 0,
    stringifyMs: 0,
    sendMs: 0,
    maxBufferedBefore: 0,
    maxBufferedAfter: 0,
  };
  bucket.count += 1;
  bucket.bytes += sample.bytes;
  bucket.stringifyMs += sample.stringifyMs;
  bucket.sendMs += sample.sendMs;
  bucket.maxBufferedBefore = Math.max(
    bucket.maxBufferedBefore,
    sample.bufferedBefore,
  );
  bucket.maxBufferedAfter = Math.max(
    bucket.maxBufferedAfter,
    sample.bufferedAfter,
  );
  wirePerfBuckets.set(key, bucket);
  scheduleWirePerfFlush();
}

function recordOutboundQueuePerf(key: string, count: number): void {
  if (!PERF_ENABLED) {
    if (isDebugEnabled()) {
      debugWarn("listen-wire", `outbound queue event: ${key} (+${count})`);
    }
    return;
  }
  recordWirePerfSample(key, {
    bytes: 0,
    stringifyMs: 0,
    sendMs: 0,
    bufferedBefore: 0,
    bufferedAfter: 0,
  });
}

function writeWirePerfFile(
  record: {
    ts: string;
    event: "protocol_emit";
    window_ms: number;
    totals: WirePerfBucket;
    buckets: Record<
      string,
      WirePerfBucket & {
        avg_bytes: number;
        avg_stringify_ms: number;
        avg_send_ms: number;
      }
    >;
  },
  fallbackLine: string,
): void {
  const filePath = PERF_FILE;
  if (!filePath) {
    console.error(fallbackLine);
    return;
  }

  try {
    const dir = dirname(filePath);
    if (wirePerfFileDirEnsured !== dir) {
      mkdirSync(dir, { recursive: true });
      wirePerfFileDirEnsured = dir;
    }
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
    });
  } catch (error) {
    if (!wirePerfFileWarningEmitted) {
      wirePerfFileWarningEmitted = true;
      console.error(
        `[Listen Perf] Failed to write LETTA_LISTENER_PERF_FILE=${filePath}`,
        error,
      );
    }
    console.error(fallbackLine);
  }
}

function flushWirePerfTelemetry(): void {
  if (wirePerfBuckets.size === 0) {
    wirePerfWindowStartedAt = 0;
    return;
  }
  const windowMs = Math.max(1, Date.now() - wirePerfWindowStartedAt);
  const totals: WirePerfBucket = {
    count: 0,
    bytes: 0,
    stringifyMs: 0,
    sendMs: 0,
    maxBufferedBefore: 0,
    maxBufferedAfter: 0,
  };
  const buckets: Record<
    string,
    WirePerfBucket & {
      avg_bytes: number;
      avg_stringify_ms: number;
      avg_send_ms: number;
    }
  > = {};
  const parts = [...wirePerfBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, bucket]) => {
      totals.count += bucket.count;
      totals.bytes += bucket.bytes;
      totals.stringifyMs += bucket.stringifyMs;
      totals.sendMs += bucket.sendMs;
      totals.maxBufferedBefore = Math.max(
        totals.maxBufferedBefore,
        bucket.maxBufferedBefore,
      );
      totals.maxBufferedAfter = Math.max(
        totals.maxBufferedAfter,
        bucket.maxBufferedAfter,
      );
      buckets[key] = {
        ...bucket,
        avg_bytes: bucket.count > 0 ? bucket.bytes / bucket.count : 0,
        avg_stringify_ms:
          bucket.count > 0 ? bucket.stringifyMs / bucket.count : 0,
        avg_send_ms: bucket.count > 0 ? bucket.sendMs / bucket.count : 0,
      };

      const stringifyMs = bucket.stringifyMs.toFixed(2);
      const sendMs = bucket.sendMs.toFixed(2);
      return `${key}{count=${bucket.count},bytes=${bucket.bytes},stringify_ms=${stringifyMs},send_ms=${sendMs},max_buffered_before=${bucket.maxBufferedBefore},max_buffered_after=${bucket.maxBufferedAfter}}`;
    });
  writeWirePerfFile(
    {
      ts: new Date().toISOString(),
      event: "protocol_emit",
      window_ms: windowMs,
      totals,
      buckets,
    },
    `[Listen Perf] protocol_emit window_ms=${windowMs} ${parts.join(" ")}`,
  );
  wirePerfBuckets.clear();
  wirePerfWindowStartedAt = 0;
}
