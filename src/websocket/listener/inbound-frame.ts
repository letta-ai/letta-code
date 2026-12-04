import type WebSocket from "ws";
import { getParsedRuntimeScope } from "./inbound-runtime-scope";
import { validateServerMessage } from "./protocol-inbound";
import { decodeWireJson, readListenerLifecycle } from "./wire-json";

function classify(data: WebSocket.RawData | string) {
  const value = decodeWireJson(data);
  const lifecycle = readListenerLifecycle(value);
  const command = lifecycle ? null : validateServerMessage(value);
  const scope =
    getParsedRuntimeScope(command) ??
    (command?.type === "runtime_start" &&
    (command.agent_id || command.conversation_id)
      ? {
          agent_id: command.agent_id ?? null,
          conversation_id: command.conversation_id ?? "default",
        }
      : null);
  return { lifecycle, command, scope };
}

const frames = new WeakMap<object, ReturnType<typeof classify>>();
export function decodeListenerFrame(data: WebSocket.RawData | string) {
  if (typeof data === "string") return classify(data);
  let frame = frames.get(data);
  if (!frame) {
    frame = classify(data);
    frames.set(data, frame);
  }
  return frame;
}
