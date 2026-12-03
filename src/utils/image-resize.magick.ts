import { runBoundedChild } from "./bounded-child";
import {
  assertImageHasDimensions,
  assertImageWithinBounds,
  buildResizeResult,
  canonicalizeOutputMediaType,
  fitsImageByteLimit,
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_WIDTH,
  type ResizeResult,
} from "./image-resize.shared";

function magick(
  buffer: Buffer,
  args: string[],
  signal?: AbortSignal,
): Promise<Buffer> {
  return runBoundedChild("magick", args, {
    input: buffer,
    timeoutMs: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    signal,
  });
}

async function getImageDimensions(buffer: Buffer, signal?: AbortSignal) {
  const output = await magick(
    buffer,
    ["identify", "-format", "%w %h %m", "-"],
    signal,
  );
  const [w, h, format] = output.toString().trim().split(" ");
  if (!w || !h || !format) throw new Error("Failed to get image dimensions");
  const width = Number.parseInt(w, 10);
  const height = Number.parseInt(h, 10);
  assertImageHasDimensions(width, height, "decoded image");
  return { width, height, format: format.toLowerCase() };
}

async function verifiedResult(
  buffer: Buffer,
  mediaType: string,
  resized: boolean,
  signal?: AbortSignal,
) {
  const { width, height, format } = await getImageDimensions(buffer, signal);
  assertImageWithinBounds(width, height, "image output");
  return buildResizeResult(
    buffer,
    canonicalizeOutputMediaType(format, mediaType),
    width,
    height,
    resized,
  );
}

export async function resizeImageIfNeeded(
  buffer: Buffer,
  inputMediaType: string,
  signal?: AbortSignal,
): Promise<ResizeResult> {
  let { width, height, format } = await getImageDimensions(buffer, signal);
  const resized = width > MAX_IMAGE_WIDTH || height > MAX_IMAGE_HEIGHT;
  const jpeg = format === "jpg" || format === "jpeg";
  let output = buffer;
  let mediaType = inputMediaType;
  if (resized || (!jpeg && format !== "png")) {
    const resize = resized
      ? ["-resize", `${MAX_IMAGE_WIDTH}x${MAX_IMAGE_HEIGHT}>`]
      : [];
    const encode = jpeg ? ["-quality", "85", "jpg:-"] : ["png:-"];
    output = await magick(buffer, ["-", ...resize, ...encode], signal);
    mediaType = jpeg ? "image/jpeg" : "image/png";
    ({ width, height, format } = await getImageDimensions(output, signal));
  }
  if (fitsImageByteLimit(output)) {
    assertImageWithinBounds(width, height, "image output");
    return buildResizeResult(
      output,
      canonicalizeOutputMediaType(format, mediaType),
      width,
      height,
      resized,
    );
  }

  const attempts = [
    ...[85, 70, 55, 40].map((quality) => ["-quality", String(quality)]),
    ...[0.75, 0.5, 0.25].map((scale) => [
      "-resize",
      `${Math.floor(width * scale)}x${Math.floor(height * scale)}`,
      "-quality",
      "70",
    ]),
  ];
  for (const args of attempts) {
    const compressed = await magick(output, ["-", ...args, "jpg:-"], signal);
    if (fitsImageByteLimit(compressed))
      return verifiedResult(compressed, "image/jpeg", true, signal);
  }
  throw new Error(
    `Image too large: ${(output.length / 1024 / 1024).toFixed(1)}MB exceeds the 5MB base64 image limit even after compression`,
  );
}
