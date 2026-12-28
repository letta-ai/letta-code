import WebSocket from "ws";
import { getListenerSocketOptions } from "./constants";

export function createListenerSocket(
  url: URL,
  apiKey: string,
  onCredentialRejection?: () => void,
): WebSocket {
  const options = getListenerSocketOptions(apiKey);
  const socket = new WebSocket(url.toString(), options);
  if (onCredentialRejection) {
    socket.once("unexpected-response", (_request, response) => {
      if (response.statusCode === 401) onCredentialRejection();
      socket.terminate();
    });
    socket.once("close", (code) => {
      if (code === 4001) onCredentialRejection();
    });
  }
  const timer = setTimeout(() => {
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }, options.handshakeTimeout);
  timer.unref?.();
  const clear = (): void => {
    clearTimeout(timer);
    for (const event of ["open", "close", "error"] as const) {
      socket.off(event, clear);
    }
  };
  for (const event of ["open", "close", "error"] as const) {
    socket.on(event, clear);
  }
  return socket;
}
