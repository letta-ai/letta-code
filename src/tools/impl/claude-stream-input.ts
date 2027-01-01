import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";
import type { ClaudeSession } from "./claude-stream-session-types";

export function writeRaw(stdin: Writable, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stdin.destroyed || stdin.writableEnded)
      return reject(new Error("Claude Code session stdin is closed"));
    stdin.write(data, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function writeInput(
  session: ClaudeSession,
  prompt: string,
  images: Base64ImageContentPart[] = [],
): Promise<void> {
  const uuid = randomUUID();
  session.latestInputUuid = uuid;
  session.unacknowledgedInputs.add(uuid);
  return writeRaw(
    session.transport.process.stdin,
    `${JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text: prompt }, ...images] } })}\n`,
  );
}
