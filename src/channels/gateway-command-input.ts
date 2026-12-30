import { StringDecoder } from "node:string_decoder";

export interface GatewayCommandInput {
  close(): void;
}

export function listenForGatewayCommands(
  onLine: (line: string) => void,
  input: NodeJS.ReadableStream = process.stdin,
): GatewayCommandInput {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const onData = (chunk: string | Buffer): void => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      onLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
    }
  };
  const onEnd = (): void => {
    buffer += decoder.end();
    if (buffer) onLine(buffer);
  };
  input.on("data", onData);
  input.once("end", onEnd);
  return {
    close: () => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.pause();
    },
  };
}
