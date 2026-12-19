import type {
  ImageContent,
  TextContent,
  ToolReturn,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { AudioContent, VideoContent } from "@/utils/audio-media";

export type ToolReturnPart =
  | TextContent
  | ImageContent
  | AudioContent
  | VideoContent;
export type ToolReturnContent = string | ToolReturnPart[];

export function asSdkToolReturn(
  content: ToolReturnContent,
): ToolReturn["tool_return"] {
  return content as ToolReturn["tool_return"];
}
