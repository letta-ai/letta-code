import type { InputIdentity } from "@/websocket/listener/types";
export const ACCEPTED_INPUT_DISPOSITION_TTL_MS = 60 * 60 * 1000;
export const MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE = 4096;
export const MAX_ACCEPTED_INPUT_DISPOSITIONS = 65_536;
export const MAX_QUEUED_INPUT_BYTES = 21 * 1024 * 1024;
export const MAX_PENDING_INPUT_BYTES = 128 * 1024 * 1024;
export function dispositionKey(
  runtimeKey: string,
  identity: InputIdentity,
): string {
  return JSON.stringify([runtimeKey, identity.domain, identity.id]);
}
