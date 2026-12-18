import { join } from "node:path";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import {
  listenerStateScope,
  scopedStateHash,
} from "@/websocket/listener/state/listener-state-scope";

export function inputDispositionPersistentPath(
  serverUrl: string,
  configRoot = resolveGlobalConfigDir(),
  scope = listenerStateScope(),
): string {
  return join(
    configRoot,
    "state",
    scopedStateHash(serverUrl, scope),
    "input-dispositions-v2.json",
  );
}
