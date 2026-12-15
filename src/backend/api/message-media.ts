import { APIError } from "@letta-ai/letta-client";
import { actingUserRequestOptions } from "@/agent/acting-user";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getRuntimeActingUserId, getRuntimeContext } from "@/runtime-context";
import type { LettaAudioSource } from "@/utils/audio-media";
import { isRecord } from "@/utils/type-guards";
import { getClient } from "./client";
import { isCloudServerUrl } from "./server-url";

export async function uploadMessageAudio(
  file: Blob,
  filename: string,
  signal?: AbortSignal,
): Promise<LettaAudioSource> {
  const scope = getRuntimeContext();
  const conversationId = scope?.conversationId || "default";
  if (
    resolveBackendMode() !== "api" ||
    !isCloudServerUrl() ||
    (conversationId === "default" && !scope?.agentId)
  ) {
    throw new Error(
      "Audio over 15 MiB requires a Cloud conversation. Trim or compress the file to 15 MiB or less.",
    );
  }
  const body = new FormData();
  body.append("file", file, filename);
  const client = await getClient();
  let result: unknown;
  try {
    result = await client.post(
      `/v1/conversations/${encodeURIComponent(conversationId)}/message-media`,
      {
        body,
        query:
          conversationId === "default"
            ? { agent_id: scope?.agentId }
            : undefined,
        ...actingUserRequestOptions(getRuntimeActingUserId()),
        signal,
        maxRetries: 0,
      },
    );
  } catch (error) {
    if (error instanceof APIError) {
      if (error.status === 404 || error.status === 501) {
        throw new Error(
          "This server does not support audio uploads. Trim or compress the file to 15 MiB or less.",
        );
      }
      if (error.status === 413) {
        throw new Error(
          "Audio exceeds the server upload limit. Trim or compress the file to 15 MiB or less.",
        );
      }
    }
    throw error;
  }
  if (
    !isRecord(result) ||
    typeof result.message_media_key !== "string" ||
    !result.message_media_key ||
    typeof result.media_type !== "string" ||
    !result.media_type
  ) {
    throw new Error(
      "Invalid audio upload response: missing message_media_key or media_type.",
    );
  }
  return {
    type: "letta",
    message_media_key: result.message_media_key,
    media_type: result.media_type,
    filename,
  };
}
