import type { MessageContentItem } from "@letta-ai/letta-agent-sdk";
import {
  allocateAudio,
  allocateImage,
  buildMessageContentFromDisplay,
} from "@/cli/helpers/paste-registry";
import { isAudioOrVideoContent } from "@/utils/audio-media";
import {
  isBase64ImageContentPart,
  SUPPORTED_BASE64_IMAGE_MEDIA_TYPES,
} from "@/utils/message-image-normalization";
import { isRecord } from "@/utils/type-guards";

export function terminalDraftContent(
  display: string,
): MessageContentItem[] | undefined {
  const parts = buildMessageContentFromDisplay(display);
  if (parts.every((part) => part.type === "text")) return;
  for (const part of parts) {
    if (
      part.type === "image" &&
      !SUPPORTED_BASE64_IMAGE_MEDIA_TYPES.has(part.source.media_type)
    )
      throw new Error("Unsupported image type");
  }
  return parts as MessageContentItem[];
}

export function queuedDraft(content: unknown): (() => string) | undefined {
  if (typeof content === "string") return () => content;
  if (!Array.isArray(content) || !content.length) return;
  const parts: (() => string)[] = [];
  for (const part of content) {
    if (!isRecord(part)) return;
    if (part.type === "text" && typeof part.text === "string") {
      const text = part.text;
      parts.push(() => text);
    } else if (
      isAudioOrVideoContent(part) &&
      part.type === "audio" &&
      part.source.type === "base64"
    ) {
      const source = part.source;
      parts.push(() => `[Audio #${allocateAudio(source)}]`);
    } else if (isBase64ImageContentPart(part)) {
      const image = {
        data: part.source.data,
        mediaType: part.source.media_type,
      };
      parts.push(() => `[Image #${allocateImage(image)}]`);
    } else return;
  }
  return () => parts.map((part) => part()).join("");
}
