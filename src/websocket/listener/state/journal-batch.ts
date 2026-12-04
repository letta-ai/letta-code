import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  FRAME_HEADER_BYTES,
  frameHeader,
  MAX_FRAME,
} from "@/websocket/listener/state/journal-frame";
import type { StateOp } from "@/websocket/listener/state/journal-values";

export const GROUP_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 128 * 1024;

export type EncodedTransaction = { chunks: Buffer[]; bytes: number };

export async function encodeTransaction(
  ops: readonly StateOp[],
): Promise<EncodedTransaction> {
  const chunks: Buffer[] = [];
  let parts = ["["];
  let length = 1;
  let bytes = 0;
  for (const [i, op] of ops.entries()) {
    const json = JSON.stringify(op);
    if (i) parts.push(",");
    parts.push(json);
    length += Buffer.byteLength(json) + (i ? 1 : 0);
    if (length >= CHUNK_BYTES) {
      chunks.push(Buffer.from(parts.join("")));
      bytes += length;
      parts = [];
      length = 0;
      await yieldTurn();
    }
  }
  parts.push("]");
  chunks.push(Buffer.from(parts.join("")));
  return { chunks, bytes: bytes + length + 1 };
}

export async function encodeGroup(
  epoch: number,
  first: number,
  group: EncodedTransaction[],
  size: number,
): Promise<Buffer> {
  if (size > MAX_FRAME) throw new Error("Journal frame too large");
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + size);
  const hash = createHash("sha256");
  let hashed = FRAME_HEADER_BYTES;
  let offset = hashed;
  frame[offset++] = 91;
  for (const [i, transaction] of group.entries()) {
    if (i) frame[offset++] = 44;
    for (const chunk of transaction.chunks) {
      offset += chunk.copy(frame, offset);
      if (offset - hashed >= CHUNK_BYTES) {
        hash.update(frame.subarray(hashed, offset));
        hashed = offset;
        await yieldTurn();
      }
    }
  }
  frame[offset++] = 93;
  if (offset !== frame.length) throw new Error("Incorrect journal batch size");
  hash.update(frame.subarray(hashed));
  frameHeader(epoch, first, group.length, size, hash.digest()).copy(frame);
  return frame;
}
