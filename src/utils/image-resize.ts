import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBoundedChild } from "./bounded-child";
import {
  isHeicMediaType,
  MAX_IMAGE_BYTES,
  type ResizeResult,
} from "./image-resize.shared";
import { electronRunAsNodeEnv } from "./letta-cli-launcher";

export type { ResizeResult } from "./image-resize.shared";
export {
  isHeicMediaType,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_INPUT_PIXELS,
  MAX_IMAGE_WIDTH,
} from "./image-resize.shared";

declare const __USE_MAGICK__: boolean | undefined;

const useMagick =
  typeof __USE_MAGICK__ !== "undefined" && __USE_MAGICK__ === true;

export class ImageWorkerMissingError extends Error {
  readonly workerPath: string;

  constructor(workerPath: string) {
    super(
      `the image processing worker is missing from this installation (expected at ${workerPath}). ` +
        "Your Letta Code installation appears to be incomplete. " +
        "Reinstall it (e.g. npm install -g @letta-ai/letta-code@latest) and try again.",
    );
    this.name = "ImageWorkerMissingError";
    this.workerPath = workerPath;
  }
}

async function resolveImageWorkerPath(): Promise<string> {
  const sourceWorkerPath = fileURLToPath(
    new URL("./image-resize-worker.ts", import.meta.url),
  );
  try {
    await access(sourceWorkerPath);
    return sourceWorkerPath;
  } catch {}
  const bundledWorkerPath = fileURLToPath(
    new URL("./image-resize-worker.js", import.meta.url),
  );
  try {
    await access(bundledWorkerPath);
    return bundledWorkerPath;
  } catch {
    throw new ImageWorkerMissingError(bundledWorkerPath);
  }
}

async function resizeWithSharpWorker(
  buffer: Buffer,
  inputMediaType: string,
  signal?: AbortSignal,
): Promise<ResizeResult> {
  const stdout = await runBoundedChild(
    process.execPath,
    [await resolveImageWorkerPath(), inputMediaType],
    {
      env: { ...process.env, ...electronRunAsNodeEnv(process.execPath) },
      timeoutMs: 30_000,
      maxBuffer: MAX_IMAGE_BYTES + 64 * 1024,
      input: buffer,
      signal,
    },
  );
  try {
    return JSON.parse(stdout.toString()) as ResizeResult;
  } catch {
    throw new Error("Image worker returned an invalid response");
  }
}

async function resizeWithConfiguredBackend(
  buffer: Buffer,
  inputMediaType: string,
  signal?: AbortSignal,
): Promise<ResizeResult> {
  if (useMagick) {
    const { resizeImageIfNeeded: magickResizeImageIfNeeded } = await import(
      "@/utils/image-resize.magick.js"
    );
    return await magickResizeImageIfNeeded(buffer, inputMediaType, signal);
  }
  return await resizeWithSharpWorker(buffer, inputMediaType, signal);
}

export async function resizeImageIfNeeded(
  buffer: Buffer,
  inputMediaType: string,
  signal?: AbortSignal,
): Promise<ResizeResult> {
  if (process.platform === "darwin" && isHeicMediaType(inputMediaType)) {
    try {
      const { convertHeicToJpegWithSips } = await import(
        "@/utils/image-resize.sips.js"
      );
      const convertedBuffer = await convertHeicToJpegWithSips(buffer, signal);
      return await resizeWithConfiguredBackend(
        convertedBuffer,
        "image/jpeg",
        signal,
      );
    } catch {
      signal?.throwIfAborted();
    }
  }

  return await resizeWithConfiguredBackend(buffer, inputMediaType, signal);
}
