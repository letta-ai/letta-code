import WebSocket from "ws";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import { WIRE_LIMITS } from "./outbound-scheduler";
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
  canSend?: () => boolean,
): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  const onError = (error: unknown) =>
    trackBoundaryError({ errorType, error, context });
  try {
    if (typeof payload === "string") {
      if (Buffer.byteLength(payload) > WIRE_LIMITS.SCOPE_BYTES)
        throw new Error("Outbound frame exceeds the wire byte budget");
      payload = JSON.parse(payload);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new Error("Expected a listener protocol object");
    const message = payload as {
      runtime?: WireScope;
      type?: string;
      accepted?: boolean;
      success?: boolean;
    } | null;
    return sendWirePayload(
      socket,
      encodeWireJson(payload),
      message?.type ?? context,
      {
        scope: message?.runtime,
        canSend,
        onError,
        disconnectOnOverflow: true,
        failure: message?.accepted === false || message?.success === false,
      },
    ).accepted;
  } catch (error) {
    onError(error);
    return false;
  }
}
