import type { Buffers, Line } from "@/cli/helpers/accumulator";
import { appendTranscriptDeltaJsonl } from "@/cli/helpers/reflection-transcript";
import { debugWarn } from "@/utils/debug";
import { getErrorMessage } from "@/utils/error";

export function seedTranscriptUserLine(
  buffers: Buffers,
  otid: string,
  text: string,
) {
  if (!text) return;
  const id = `user-${otid}`;
  buffers.byId.set(id, { kind: "user", id, text, otid });
  buffers.userLineIdByOtid.set(otid, id);
  buffers.order.push(id);
}

export async function appendHeadlessTranscript(
  agentId: string,
  conversationId: string,
  lines: Line[],
) {
  try {
    await appendTranscriptDeltaJsonl(agentId, conversationId, lines);
  } catch (error) {
    debugWarn(
      "memory",
      `Failed to append transcript delta: ${getErrorMessage(error)}`,
    );
  }
}
