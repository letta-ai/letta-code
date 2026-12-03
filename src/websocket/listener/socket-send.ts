import WebSocket from "ws";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import {
  encodeWireJson,
  sendWirePayload,
  type WireScope,
} from "./wire-payload";

export function safeSocketSend(
  socket: WebSocket,
  payload: unknown,
  errorType: string,
  context: string,
): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  const onError = (error: unknown) =>
    trackBoundaryError({ errorType, error, context });
  try {
    const message = payload as {
      runtime?: WireScope;
      type?: string;
      accepted?: boolean;
      success?: boolean;
    } | null;
    return sendWirePayload(
      socket,
      typeof payload === "string" ? payload : encodeWireJson(payload),
      message?.type ?? context,
      {
        scope: message?.runtime,
        onError,
        failure: message?.accepted === false || message?.success === false,
      },
    ).accepted;
  } catch (error) {
    onError(error);
    return false;
  }
}
