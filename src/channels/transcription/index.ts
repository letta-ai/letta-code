import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { runBoundedChild } from "@/utils/bounded-child";

export interface TranscriptionResult {
  success: boolean;
  text?: string;
  error?: string;
}

const OPENAI_TRANSCRIPTION_API_URL =
  "https://api.openai.com/v1/audio/transcriptions";
const OPENAI_TRANSCRIPTION_MODEL = "gpt-4o-transcribe";
const TRANSCRIPTION_TIMEOUT_MS = 30_000;

const OPENAI_SUPPORTED_AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".m4a",
  ".mp3",
  ".mp4",
  ".mpeg",
  ".mpga",
  ".oga",
  ".ogg",
  ".wav",
  ".webm",
]);

function audioMimeTypeForPath(localPath: string): string {
  switch (extname(localPath).toLowerCase()) {
    case ".flac":
      return "audio/flac";
    case ".m4a":
      return "audio/mp4";
    case ".mp3":
    case ".mpeg":
    case ".mpga":
      return "audio/mpeg";
    case ".mp4":
      return "video/mp4";
    case ".oga":
    case ".ogg":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    case ".webm":
      return "audio/webm";
    default:
      return "audio/mp4";
  }
}

async function prepareOpenAiTranscriptionFile(
  localPath: string,
  signal?: AbortSignal,
): Promise<{
  localPath: string;
  cleanup?: () => Promise<void>;
}> {
  if (OPENAI_SUPPORTED_AUDIO_EXTENSIONS.has(extname(localPath).toLowerCase())) {
    return { localPath };
  }

  const tempDir = await mkdtemp(join(tmpdir(), "letta-transcription-"));
  const convertedPath = join(tempDir, `${basename(localPath)}.m4a`);
  try {
    await runBoundedChild(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        localPath,
        "-vn",
        "-c:a",
        "aac",
        "-fs",
        String(25 * 1024 * 1024 + 1),
        convertedPath,
      ],
      { timeoutMs: TRANSCRIPTION_TIMEOUT_MS, signal },
    );
    if ((await stat(convertedPath)).size > 25 * 1024 * 1024)
      throw new Error("converted audio exceeds the upload limit");
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw new Error(
      `Unsupported audio format ${extname(localPath).replace(/^\./, "") || "unknown"}; ffmpeg conversion failed. ffmpeg is required to transcribe this audio format; install ffmpeg on the channel listener machine. ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    localPath: convertedPath,
    cleanup: () => rm(tempDir, { recursive: true, force: true }),
  };
}

export function isTranscriptionConfigured(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export async function transcribeAudioFile(
  localPath: string,
  signal?: AbortSignal,
): Promise<TranscriptionResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return {
      success: false,
      error: "OPENAI_API_KEY not set; transcription skipped.",
    };
  }

  try {
    const prepared = await prepareOpenAiTranscriptionFile(localPath, signal);
    try {
      const buffer = await readFile(prepared.localPath, { signal });
      const filename = basename(prepared.localPath);

      const formData = new FormData();
      const blob = new Blob([buffer], {
        type: audioMimeTypeForPath(prepared.localPath),
      });
      formData.append("file", blob, filename);
      formData.append("model", OPENAI_TRANSCRIPTION_MODEL);

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        TRANSCRIPTION_TIMEOUT_MS,
      );

      try {
        const response = await fetch(OPENAI_TRANSCRIPTION_API_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: formData,
          signal: signal
            ? AbortSignal.any([controller.signal, signal])
            : controller.signal,
        });

        if (!response.ok) {
          const errorText = await response.text();
          return {
            success: false,
            error: `OpenAI transcription API error (${response.status}): ${errorText}`,
          };
        }

        const data = (await response.json()) as { text: string };
        return { success: true, text: data.text };
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      await prepared.cleanup?.();
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
