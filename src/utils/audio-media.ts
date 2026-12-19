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

function parseWavHeader(bytes: Buffer, fileSize: number) {
  if (
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE"
  )
    return;

  const end = bytes.readUInt32LE(4) + 8;
  if (end > fileSize) return;
  let sampleRate = 0;
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= end) {
    if (offset + 8 > bytes.length) return "incomplete";
    const id = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + size > end) return;
    if (id === "fmt ") {
      if (size < 16) return;
      if (offset + 16 > bytes.length) return "incomplete";
      sampleRate = bytes.readUInt32LE(offset + 4);
      byteRate = bytes.readUInt32LE(offset + 8);
      const channels = bytes.readUInt16LE(offset + 2);
      const blockAlign = bytes.readUInt16LE(offset + 12);
      if (!channels || !sampleRate || !byteRate || !blockAlign) return;
      if (
        bytes.readUInt16LE(offset) === 1 &&
        byteRate !== sampleRate * blockAlign
      )
        return;
    } else if (id === "data") {
      if (!byteRate || !size) return;
      return { durationSeconds: size / byteRate, sampleRate };
    }
    offset += size + (size % 2);
  }
  return undefined;
}

export function wavSourceMetadata(bytes: Buffer, fileSize = bytes.length) {
  const header = parseWavHeader(bytes, fileSize);
  if (header === "incomplete") return undefined;
  if (!header) return {};
  return {
    duration_seconds: header.durationSeconds,
    sample_rate: header.sampleRate,
  };
}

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
