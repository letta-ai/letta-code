import type { TextContent } from "@letta-ai/letta-client/resources/agents/messages";
import type { ExternalToolCallResultContent } from "@/types/external-tool-protocol";
import {
  type AudioContent,
  isAudioOrVideoContent,
  type VideoContent,
} from "@/utils/audio-media";
import type { ToolReturnContent, ToolReturnPart } from "./tool-return-content";

export function normalizeExternalToolResultContent(
  content: readonly (
    | ExternalToolCallResultContent
    | AudioContent
    | VideoContent
  )[],
): ToolReturnContent {
  const normalized = content.flatMap<ToolReturnPart>((part) => {
    if (isAudioOrVideoContent(part)) return [part];
    if (part.type === "text" && typeof part.text === "string") {
      return [{ type: "text", text: part.text }];
    }
    if (
      part.type === "image" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string"
    ) {
      return [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: part.mimeType,
            data: part.data,
          },
        },
      ];
    }
    return [];
  });

  if (normalized.some((part) => part.type !== "text")) {
    return normalized;
  }

  const text = normalized
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  return text || JSON.stringify(content);
}
