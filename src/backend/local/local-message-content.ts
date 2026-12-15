import { isAudioOrVideoContent } from "@/utils/audio-media";
import { isRecord } from "@/utils/type-guards";
import type { LocalImageContent, LocalInputPart } from "./local-message";

export function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

export function localInputParts(value: unknown): LocalInputPart[] {
  const parts: LocalInputPart[] = [];
  if (Array.isArray(value)) {
    for (const part of value) {
      if (!isRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (isAudioOrVideoContent(part)) {
        parts.push(part);
      } else {
        const image = localImageContentFromLegacyImage(part);
        if (image) parts.push(image);
      }
    }
  }
  return parts.length > 0 ? parts : textContent(textFromContent(value));
}

function localImageContentFromLegacyImage(
  part: Record<string, unknown>,
): LocalImageContent | null {
  if (part.type !== "image" || !isRecord(part.source)) return null;
  const source = part.source;
  if (source.type !== "base64") return null;
  const mediaType = source.media_type;
  const data = source.data;
  if (typeof mediaType !== "string" || typeof data !== "string") return null;
  return { type: "image", mimeType: mediaType, data };
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!isRecord(part)) return "";
        if (part.type === "text" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter((text) => text.length > 0)
      .join("\n");
  }
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}
