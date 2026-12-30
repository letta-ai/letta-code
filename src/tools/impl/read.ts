import { Blob as NodeBlob } from "node:buffer";
import { promises as fs, openAsBlob } from "node:fs";
import * as path from "node:path";
import type {
  ImageContent,
  TextContent,
} from "@letta-ai/letta-client/resources/agents/messages";
import { uploadMessageAudio } from "@/backend/api/message-media";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import type { ToolReturnContent } from "@/tools/tool-return-content";
import {
  AUDIO_MEDIA_TYPES,
  type AudioContent,
  MAX_INLINE_AUDIO_BYTES,
  MAX_UPLOAD_AUDIO_BYTES,
  wavSourceMetadata,
} from "@/utils/audio-media";
import { debugLog } from "@/utils/debug.js";
import { expandFilePath } from "@/utils/file-path";
import {
  ImageWorkerMissingError,
  resizeImageIfNeeded,
} from "@/utils/image-resize.js";
import { getUtf16Bom, readUtf8TextStrict } from "@/utils/text-files";
import { OVERFLOW_CONFIG, writeOverflowFile } from "./overflow.js";
import { LIMITS, truncateByChars } from "./truncation.js";
import { validateRequiredParams } from "./validation.js";

interface ReadArgs {
  file_path: string;
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
}

export type { ToolReturnContent };

interface ReadResult {
  content: ToolReturnContent;
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".heic",
  ".heif",
]);

function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

function getMediaType(ext: string): string {
  const types: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/png",
    ".heic": "image/heic",
    ".heif": "image/heif",
  };
  return types[ext] || "image/png";
}

async function readImageFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<Array<TextContent | ImageContent>> {
  const buffer = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mediaType = getMediaType(ext);

  let result: Awaited<ReturnType<typeof resizeImageIfNeeded>>;
  try {
    result = await resizeImageIfNeeded(buffer, mediaType, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ImageWorkerMissingError) {
      trackBoundaryError({
        errorType: "image_worker_missing",
        error,
        context: "read_tool_image",
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read image file: ${filePath} (${detail})`);
  }

  return [
    {
      type: "text",
      text: `[Image: ${path.basename(filePath)}${result.resized ? " (resized to fit API limits)" : ""}]`,
    },
    {
      type: "image",
      source: {
        type: "base64",
        media_type: result.mediaType,
        data: result.data,
      },
    },
  ];
}

async function readUploadedWavMetadata(file: Blob, signal?: AbortSignal) {
  if (!(file instanceof NodeBlob)) return;
  for (let length = 64 * 1024; ; length *= 2) {
    signal?.throwIfAborted();
    const bytes = Buffer.from(await file.slice(0, length).arrayBuffer());
    const metadata = wavSourceMetadata(bytes, file.size);
    if (metadata || length >= file.size) return metadata;
  }
}

async function readAudioFile(
  filePath: string,
  mediaType: string,
  signal?: AbortSignal,
): Promise<ReadResult> {
  signal?.throwIfAborted();
  const filename = path.basename(filePath);
  const file = await openAsBlob(filePath, { type: mediaType });
  if (file.size > MAX_UPLOAD_AUDIO_BYTES) {
    throw new Error(
      "Audio file too large. Trim or compress the file to 50 MiB or less for Cloud upload.",
    );
  }
  let source: AudioContent["source"];
  if (file.size <= MAX_INLINE_AUDIO_BYTES) {
    const bytes = Buffer.from(await file.arrayBuffer());
    source = {
      type: "base64",
      media_type: mediaType,
      data: bytes.toString("base64"),
      filename,
      ...(mediaType === "audio/wav" && wavSourceMetadata(bytes)),
    };
  } else {
    const metadata =
      mediaType === "audio/wav"
        ? await readUploadedWavMetadata(file, signal)
        : undefined;
    source = {
      ...(await uploadMessageAudio(file, filename, signal)),
      ...metadata,
    };
  }
  signal?.throwIfAborted();
  return {
    content: [
      {
        type: "text",
        text: `[Audio: ${filename} (${file.size} bytes, ${source.media_type})]`,
      },
      { type: "audio", source },
    ],
  };
}

async function isBinaryFile(filePath: string): Promise<boolean> {
  try {
    const fd = await fs.open(filePath, "r");
    try {
      const stats = await fd.stat();
      const bufferSize = Math.min(8192, stats.size);
      if (bufferSize === 0) return false;
      const buffer = Buffer.alloc(bufferSize);
      const { bytesRead } = await fd.read(buffer, 0, bufferSize, 0);
      if (bytesRead === 0) return false;
      if (getUtf16Bom(buffer.subarray(0, bytesRead))) return false;

      for (let i = 0; i < bytesRead; i++) {
        if (buffer[i] === 0) return true;
      }

      const text = buffer.slice(0, bytesRead).toString("utf-8");
      let controlCharCount = 0;
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 9 || (code > 13 && code < 32)) {
          controlCharCount++;
        }
      }
      return controlCharCount / text.length > 0.3;
    } finally {
      await fd.close();
    }
  } catch {
    return false;
  }
}

function formatWithLineNumbers(
  content: string,
  offset?: number,
  limit?: number,
  workingDirectory?: string,
): string {
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  const originalLineCount = lines.length;
  const startLine = Math.max(0, Math.trunc(offset ?? 1) - 1);

  const effectiveLimit = Math.max(0, limit ?? LIMITS.READ_MAX_LINES);
  const endLine = Math.min(startLine + effectiveLimit, lines.length);
  const actualStartLine = Math.min(startLine, lines.length);
  const actualEndLine = Math.min(endLine, lines.length);
  const selectedLines = lines.slice(actualStartLine, actualEndLine);

  let linesWereTruncatedInLength = false;
  const formattedLines = selectedLines.map((line, index) => {
    const lineNumber = actualStartLine + index + 1;

    if (line.length > LIMITS.READ_MAX_CHARS_PER_LINE) {
      linesWereTruncatedInLength = true;
      const truncated = line.slice(0, LIMITS.READ_MAX_CHARS_PER_LINE);
      return `${lineNumber}\t${truncated}... [line truncated]`;
    }

    return `${lineNumber}\t${line}`;
  });

  let result = formattedLines.join("\n");

  let wasTruncatedByTotalChars = false;
  if (result.length > LIMITS.READ_OUTPUT_CHARS) {
    wasTruncatedByTotalChars = true;
    result = truncateByChars(result, LIMITS.READ_OUTPUT_CHARS, "Read").content;
  }

  const notices: string[] = [];
  const wasTruncatedByLineCount =
    limit === undefined && actualEndLine < originalLineCount;

  let overflowPath: string | undefined;
  if (
    (wasTruncatedByLineCount ||
      linesWereTruncatedInLength ||
      wasTruncatedByTotalChars) &&
    OVERFLOW_CONFIG.ENABLED &&
    workingDirectory
  ) {
    try {
      overflowPath = writeOverflowFile(content, workingDirectory, "Read");
    } catch (error) {
      debugLog("read", "Failed to write overflow file: %O", error);
    }
  }

  if (wasTruncatedByLineCount) {
    notices.push(
      `\n\n[File truncated: showing lines ${actualStartLine + 1}-${actualEndLine} of ${originalLineCount} total lines. Use offset and limit parameters to read other sections.]`,
    );
  }

  if (linesWereTruncatedInLength) {
    notices.push(
      `\n\n[Some lines exceeded ${LIMITS.READ_MAX_CHARS_PER_LINE.toLocaleString()} characters and were truncated.]`,
    );
  }

  if (wasTruncatedByTotalChars) {
    notices.push(
      `\n\n[Use offset and limit parameters to read the file in smaller sections.]`,
    );
  }

  if (overflowPath) {
    notices.push(`\n\n[Full file content written to: ${overflowPath}]`);
  }

  if (notices.length > 0) {
    result += notices.join("");
  }

  return result;
}

export async function read(args: ReadArgs): Promise<ReadResult> {
  validateRequiredParams(args, ["file_path"], "Read");
  const { file_path, offset, limit } = args;
  const userCwd = getCurrentWorkingDirectory();
  const resolvedPath = expandFilePath(file_path, userCwd);
  try {
    const stats = await fs.stat(resolvedPath);
    if (stats.isDirectory())
      throw new Error(`Path is a directory, not a file: ${resolvedPath}`);

    const mediaType =
      AUDIO_MEDIA_TYPES[path.extname(resolvedPath).toLowerCase()];
    if (mediaType && stats.isFile()) {
      return await readAudioFile(resolvedPath, mediaType, args.signal);
    }

    if (isImageFile(resolvedPath)) {
      const maxImageSize = 20 * 1024 * 1024;
      if (stats.size > maxImageSize) {
        throw new Error(
          `Image file too large: ${stats.size} bytes (max ${maxImageSize} bytes)`,
        );
      }
      const imageContent = await readImageFile(resolvedPath, args.signal);
      return { content: imageContent };
    }

    const maxSize = 10 * 1024 * 1024;
    if (stats.size > maxSize)
      throw new Error(
        `File too large: ${stats.size} bytes (max ${maxSize} bytes)`,
      );
    if (await isBinaryFile(resolvedPath))
      throw new Error(`Cannot read binary file: ${resolvedPath}`);
    const content = await readUtf8TextStrict(resolvedPath);
    if (content.trim() === "") {
      return {
        content: `${SYSTEM_REMINDER_OPEN}\nThe file ${resolvedPath} exists but has empty contents.\n${SYSTEM_REMINDER_CLOSE}`,
      };
    }
    const formattedContent = formatWithLineNumbers(
      content,
      offset,
      limit,
      userCwd,
    );
    return { content: formattedContent };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error(
        `File does not exist. Attempted path: ${resolvedPath}. Current working directory: ${userCwd}`,
      );
    } else if (err.code === "EACCES")
      throw new Error(`Permission denied: ${resolvedPath}`);
    else if (err.code === "EISDIR")
      throw new Error(`Path is a directory: ${resolvedPath}`);
    else if (err.message) throw err;
    else throw new Error(`Failed to read file: ${String(err)}`);
  }
}
