import { decodeListenerFrame } from "./inbound-frame";
import { decodeWireJson, rawDataByteLength } from "./wire-json";

export { rawDataByteLength } from "./wire-json";

import type WebSocket from "ws";

export const MAX_PENDING_STARTUP_FRAMES_PER_LANE = 64;
export const MAX_PENDING_STARTUP_FRAME_BYTES_PER_LANE = 512 * 1024;
export const MAX_PENDING_STARTUP_FRAMES = 4096;
export const MAX_PENDING_STARTUP_FRAME_BYTES = 8 * 1024 * 1024;

type Frame = WebSocket.RawData;
type Handle = (frame: Frame) => Promise<void>;
type Scope = ReturnType<typeof decodeListenerFrame>["scope"];
type Preparation = () => Promise<void>;
type Pending = { data: Frame; bytes: number };
type Lane = { pending: Set<Pending>; bytes: number };
export class StartupFrameBuffer {
  #frames: WebSocket.RawData[] = [];
  #bytes = 0;
  #queued = new Set<Pending>();
  #queuedBytes = 0;
  #lanes = new Map<string, Lane>();
  #prepare?: (scope: Scope) => Preparation | undefined;
  #reject?: (data: Frame, reason: string) => void;
  #isCurrent = () => true;

  #phase: "buffering" | "draining" | "live" | "terminated" = "buffering";

  constructor(
    private readonly onOverflow: (
      capacity: "frame_count" | "byte_count",
    ) => void = () => {},
  ) {}

  static forSockets(
    controlSocket: Pick<WebSocket, "terminate">,
    getStreamSocket: () => Pick<WebSocket, "terminate"> | null,
    report: (errorType: string, error: unknown, context: string) => void,
    onOverflow?: (capacity: "frame_count" | "byte_count") => void,
  ): StartupFrameBuffer {
    return new StartupFrameBuffer((capacity) => {
      onOverflow?.(capacity);
      StartupFrameBuffer.terminateIngress(
        controlSocket,
        getStreamSocket(),
        report,
      );
    });
  }

  push(data: WebSocket.RawData): boolean {
    if (this.#phase === "terminated") return false;
    const bytes = rawDataByteLength(data);
    const capacity =
      this.frameCount >= MAX_PENDING_STARTUP_FRAMES
        ? "frame_count"
        : bytes > MAX_PENDING_STARTUP_FRAME_BYTES - this.byteLength
          ? "byte_count"
          : null;
    if (capacity) {
      if (this.#phase === "draining" && this.#reject)
        this.#reject(data, "Startup queue capacity exceeded");
      else this.failOverflow(capacity);
      return false;
    }
    this.#frames.push(data);
    this.#bytes += bytes;
    return true;
  }

  drain(): WebSocket.RawData[] {
    if (this.#phase === "terminated") return [];
    const frames = this.#frames;
    this.#frames = [];
    this.#bytes = 0;
    return frames;
  }

  prepend(frames: WebSocket.RawData[]): boolean {
    if (this.#phase !== "buffering" || frames.length === 0) {
      return frames.length === 0;
    }
    const bytes = frames.reduce(
      (total, frame) => total + rawDataByteLength(frame),
      0,
    );
    const capacity =
      frames.length + this.#frames.length > MAX_PENDING_STARTUP_FRAMES
        ? "frame_count"
        : bytes > MAX_PENDING_STARTUP_FRAME_BYTES - this.byteLength
          ? "byte_count"
          : null;
    if (capacity) {
      this.failOverflow(capacity);
      return false;
    }
    this.#frames = [...frames, ...this.#frames];
    this.#bytes += bytes;
    return true;
  }

  takeRequestlessInputFrames(): WebSocket.RawData[] {
    if (this.#phase === "terminated") return [];
    const legacy: WebSocket.RawData[] = [];
    const retained: WebSocket.RawData[] = [];
    for (const frame of [
      ...Array.from(this.#queued, (item) => item.data),
      ...this.#frames,
    ]) {
      const parsed = decodeWireJson(frame) as {
        type?: unknown;
        request_id?: unknown;
        payload?: { kind?: unknown };
      } | null;
      if (
        parsed?.type === "message" ||
        (parsed?.type === "input" &&
          parsed.request_id === undefined &&
          parsed.payload?.kind === "create_message")
      )
        legacy.push(frame);
      else retained.push(frame);
    }
    this.clear();
    this.#frames = retained;
    this.#bytes = retained.reduce(
      (total, frame) => total + rawDataByteLength(frame),
      0,
    );
    return legacy;
  }

  clear(): void {
    this.#queued.clear();
    this.#queuedBytes = 0;
    for (const lane of this.#lanes.values()) lane.pending.clear();
    this.#lanes.clear();
    this.#frames = [];
    this.#bytes = 0;
  }

  get frameCount(): number {
    return this.#frames.length + this.#queued.size;
  }

  get byteLength(): number {
    return this.#bytes + this.#queuedBytes;
  }

  get phase(): "buffering" | "draining" | "live" | "terminated" {
    return this.#phase;
  }

  abort(): void {
    if (this.#phase === "terminated") return;
    this.clear();
    this.#phase = "terminated";
  }

  failOverflow(capacity: "frame_count" | "byte_count" = "frame_count"): void {
    if (this.#phase === "terminated") return;
    this.onOverflow(capacity);
    this.clear();
    this.#phase = "terminated";
  }

  accept(
    data: WebSocket.RawData,
    handleMessage: (frame: WebSocket.RawData) => Promise<void>,
  ): void {
    if (this.#phase === "terminated") return;
    if (this.#phase !== "live") {
      this.push(data);
      return;
    }
    this.admit(data, handleMessage, false);
  }

  private admit(
    frame: WebSocket.RawData,
    handle: (frame: WebSocket.RawData) => Promise<void>,
    startup: boolean,
  ): void {
    const { scope } = decodeListenerFrame(frame);
    const key = JSON.stringify(scope);
    let lane = this.#lanes.get(key);
    const barrier = lane ? undefined : this.#prepare?.(scope);
    if (!lane && !startup && !barrier) {
      if (this.#isCurrent()) void handle(frame);
      return;
    }
    const bytes = rawDataByteLength(frame);
    if (
      !startup &&
      (this.frameCount >= MAX_PENDING_STARTUP_FRAMES ||
        bytes > MAX_PENDING_STARTUP_FRAME_BYTES - this.byteLength ||
        (lane?.pending.size ?? 0) >= MAX_PENDING_STARTUP_FRAMES_PER_LANE ||
        bytes > MAX_PENDING_STARTUP_FRAME_BYTES_PER_LANE - (lane?.bytes ?? 0))
    ) {
      this.#reject?.(
        frame,
        "Startup queue capacity exceeded for this conversation",
      );
      return;
    }
    const existing = !!lane;
    lane ??= { pending: new Set(), bytes: 0 };
    const item = { data: frame, bytes };
    lane.pending.add(item);
    lane.bytes += bytes;
    this.#queued.add(item);
    this.#queuedBytes += bytes;
    if (!existing) {
      this.#lanes.set(key, lane);
      void this.pump(key, lane, handle, barrier);
    }
  }

  private async pump(
    key: string,
    lane: Lane,
    handle: Handle,
    barrier?: Preparation,
  ): Promise<void> {
    let recoveryFailed = false;
    try {
      if (barrier) await barrier();
    } catch {
      recoveryFailed = true;
    }
    try {
      for (const item of lane.pending) {
        if (!this.#isCurrent() || this.#phase === "terminated") return;
        lane.pending.delete(item);
        lane.bytes -= item.bytes;
        this.#queued.delete(item);
        this.#queuedBytes -= item.bytes;
        if (recoveryFailed)
          this.#reject?.(
            item.data,
            "Startup recovery failed for this conversation",
          );
        else {
          try {
            await handle(item.data);
          } catch {
            this.#reject?.(
              item.data,
              "Startup dispatch failed for this conversation",
            );
          }
        }
      }
    } finally {
      if (this.#lanes.get(key) === lane) this.#lanes.delete(key);
    }
  }

  async drainToLive(
    handleMessage: (frame: WebSocket.RawData) => Promise<void>,
    isCurrentAndOpen: () => boolean,
    prepare?: (scope: Scope) => Preparation | undefined,
    reject?: (frame: Frame, reason: string) => void,
  ): Promise<boolean> {
    this.#reject = reject;
    this.#isCurrent = isCurrentAndOpen;
    this.#prepare = prepare;
    if (this.#phase === "terminated" || !isCurrentAndOpen()) {
      this.abort();
      return false;
    }
    this.#phase = "draining";
    let count = 0;
    while (this.#frames.length) {
      const frame = this.#frames.shift()!;
      this.#bytes -= rawDataByteLength(frame);
      this.admit(frame, handleMessage, true);
      if (++count % 32 === 0)
        await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.phase === "terminated" || !isCurrentAndOpen()) {
        this.abort();
        return false;
      }
    }
    this.#phase = "live";
    return true;
  }

  static terminateIngress(
    controlSocket: Pick<WebSocket, "terminate">,
    streamSocket: Pick<WebSocket, "terminate"> | null,
    report: (errorType: string, error: unknown, context: string) => void,
  ): void {
    report(
      "listener_startup_ingress_overflow",
      new Error("Listener startup ingress buffer exceeded its limit"),
      "listener_startup",
    );
    for (const socket of new Set(
      [controlSocket, streamSocket].filter(Boolean),
    )) {
      socket?.terminate();
    }
  }
}
