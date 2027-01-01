import type WebSocket from "ws";
import { decodeListenerFrame } from "./inbound-frame";
import { safeSocketSend } from "./socket-send";
import {
  MAX_PENDING_STARTUP_FRAME_BYTES,
  MAX_PENDING_STARTUP_FRAMES,
  rawDataByteLength,
  type StartupFrameBuffer,
} from "./startup-frame-buffer";
import type {
  ListenerRuntime,
  StartupFrameCapacity,
  StartupFrameHandoff,
  StartupIngressOwner,
} from "./types";
import { commandRejection } from "./wire-json";

export function createReportedIngressHandler(
  handleMessage: (data: WebSocket.RawData) => Promise<void>,
  report: (errorType: string, error: unknown, context: string) => void,
  onError: (error: Error) => void,
): (data: WebSocket.RawData) => Promise<void> {
  return async (data) => {
    try {
      await handleMessage(data);
    } catch (error) {
      report(
        "listener_message_handler_failed",
        error,
        "listener_message_handler",
      );
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  };
}

export async function waitForStartupOrAbort(
  startup: Promise<void> | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([startup, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function emptyStartupFrameHandoff(): StartupFrameHandoff {
  return { kind: "frames", frames: [], byteLength: 0 };
}

function exceededStartupCapacity(
  frameCount: number,
  byteLength: number,
): StartupFrameCapacity | null {
  if (frameCount > MAX_PENDING_STARTUP_FRAMES) return "frame_count";
  if (byteLength > MAX_PENDING_STARTUP_FRAME_BYTES) return "byte_count";
  return null;
}

export function handoffRequestlessStartupFrames(
  runtime: ListenerRuntime,
  owner: StartupIngressOwner,
  buffer: StartupFrameBuffer,
): boolean {
  if (
    !owner.handoffEnabled ||
    runtime.startupGenerationByLineage.get(owner.lineageId) !== owner.generation
  ) {
    return false;
  }
  const frames = buffer.takeRequestlessInputFrames();
  if (frames.length === 0) return false;
  const prior =
    runtime.pendingStartupFramesByLineage.get(owner.lineageId) ??
    emptyStartupFrameHandoff();
  if (prior.kind === "overflow") {
    return true;
  }
  const addedBytes = frames.reduce(
    (total, frame) => total + rawDataByteLength(frame),
    0,
  );
  const byteLength = prior.byteLength + addedBytes;
  const capacity = exceededStartupCapacity(
    prior.frames.length + frames.length,
    byteLength,
  );
  const next: StartupFrameHandoff = capacity
    ? { kind: "overflow", capacity }
    : {
        kind: "frames",
        frames: [...prior.frames, ...frames],
        byteLength,
      };
  runtime.pendingStartupFramesByLineage.set(owner.lineageId, next);
  return true;
}

export function poisonCurrentStartupIngressOwner(
  runtime: ListenerRuntime,
  owner: StartupIngressOwner,
  capacity: StartupFrameCapacity,
): boolean {
  if (
    !owner.handoffEnabled ||
    runtime.startupGenerationByLineage.get(owner.lineageId) !== owner.generation
  ) {
    return false;
  }
  runtime.pendingStartupFramesByLineage.set(owner.lineageId, {
    kind: "overflow",
    capacity,
  });
  return true;
}

export type StartupFrameHandoffClaim = {
  readonly handoff: StartupFrameHandoff;
  commit(): void;
  poison(capacity: StartupFrameCapacity): void;
};

export function claimRequestlessStartupFrameHandoff(
  runtime: ListenerRuntime,
  owner: StartupIngressOwner,
): StartupFrameHandoffClaim {
  if (
    !owner.handoffEnabled ||
    runtime.startupGenerationByLineage.get(owner.lineageId) !== owner.generation
  ) {
    return {
      handoff: emptyStartupFrameHandoff(),
      commit: () => {},
      poison: () => {},
    };
  }
  const handoff =
    runtime.pendingStartupFramesByLineage.get(owner.lineageId) ??
    emptyStartupFrameHandoff();
  return {
    handoff,
    commit: () => {
      if (
        handoff.kind === "frames" &&
        runtime.startupGenerationByLineage.get(owner.lineageId) ===
          owner.generation &&
        runtime.pendingStartupFramesByLineage.get(owner.lineageId) === handoff
      ) {
        runtime.pendingStartupFramesByLineage.delete(owner.lineageId);
      }
    },
    poison: (capacity) => {
      if (
        runtime.startupGenerationByLineage.get(owner.lineageId) ===
          owner.generation &&
        runtime.pendingStartupFramesByLineage.get(owner.lineageId) === handoff
      ) {
        runtime.pendingStartupFramesByLineage.set(owner.lineageId, {
          kind: "overflow",
          capacity,
        });
      }
    },
  };
}

export function activateStartupIngress(
  buffer: StartupFrameBuffer,
  handleMessage: (data: WebSocket.RawData) => Promise<void>,
  isCurrentAndOpen: () => boolean,
  claimHandoff?: () => StartupFrameHandoffClaim,
  prepare?: Parameters<StartupFrameBuffer["drainToLive"]>[2],
  socket?: WebSocket,
): () => Promise<boolean> {
  return () => {
    const claim = claimHandoff?.() ?? {
      handoff: emptyStartupFrameHandoff(),
      commit: () => {},
      poison: () => {},
    };
    if (claim.handoff.kind === "overflow") {
      buffer.failOverflow();
      return Promise.resolve(false);
    }
    const capacity = exceededStartupCapacity(
      claim.handoff.frames.length + buffer.frameCount,
      claim.handoff.byteLength + buffer.byteLength,
    );
    if (capacity) {
      claim.poison(capacity);
      buffer.failOverflow();
      return Promise.resolve(false);
    }
    if (!buffer.prepend(claim.handoff.frames)) return Promise.resolve(false);
    claim.commit();
    return buffer.drainToLive(
      handleMessage,
      isCurrentAndOpen,
      prepare,
      (frame, error) => {
        if (!socket || !isCurrentAndOpen()) return;
        const { command, scope } = decodeListenerFrame(frame);
        if (!command) return;
        safeSocketSend(
          socket,
          {
            ...commandRejection(command.type),
            request_id:
              "request_id" in command ? command.request_id : undefined,
            runtime: scope,
            ...(command.type === "input" || command.type === "input_batch"
              ? { retryable: true }
              : {}),
            error,
          },
          "listener_startup_admission_failed",
          "listener_startup",
        );
      },
    );
  };
}
