import { isRecord } from "./type-guards";

export interface Base64AudioSource {
  type: "base64";
  media_type: string;
  data: string;
  filename?: string;
  duration_seconds?: number;
  sample_rate?: number;
}

export interface LettaAudioSource {
  type: "letta";
  media_type: string;
  message_media_key?: string;
  file_id?: string;
  data?: string;
  filename?: string;
  duration_seconds?: number;
  sample_rate?: number;
}

export interface AudioContent {
  type: "audio";
  source: Base64AudioSource | LettaAudioSource;
}

export interface VideoContent {
  type: "video";
  source: AudioContent["source"];
}

export const MAX_INLINE_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_UPLOAD_AUDIO_BYTES = 50 * 1024 * 1024;

export const AUDIO_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
  ".pcm": "audio/pcm",
};

export function isAudioOrVideoContent(
  value: unknown,
): value is AudioContent | VideoContent {
  if (!isRecord(value) || (value.type !== "audio" && value.type !== "video"))
    return false;
  const source = value.source;
  if (!isRecord(source) || typeof source.media_type !== "string") return false;
  if (source.filename !== undefined && typeof source.filename !== "string")
    return false;
  if (
    source.duration_seconds !== undefined &&
    !Number.isFinite(source.duration_seconds)
  )
    return false;
  if (source.sample_rate !== undefined && !Number.isFinite(source.sample_rate))
    return false;
  if (source.type === "base64") return typeof source.data === "string";
  return (
    source.type === "letta" &&
    [source.message_media_key, source.file_id, source.data].every(
      (field) => field === undefined || typeof field === "string",
    )
  );
}
