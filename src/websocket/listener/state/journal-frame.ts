import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { readAt } from "@/websocket/listener/state/state-files";

const MAGIC = Buffer.from("LSJ1");
const FIELDS = 28;
const HEADER = FIELDS + 64;
export const MAX_FRAME = 32 * 1024 * 1024;

function sha(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

export function encodeFrame(
  epoch: number,
  lsn: number,
  count: number,
  body: Buffer,
): Buffer {
  if (body.length > MAX_FRAME || count < 1)
    throw new Error("Journal frame too large or empty");
  const header = Buffer.alloc(HEADER);
  MAGIC.copy(header);
  header.writeBigUInt64BE(BigInt(epoch), 4);
  header.writeBigUInt64BE(BigInt(lsn), 12);
  header.writeUInt32BE(count, 20);
  header.writeUInt32BE(body.length, 24);
  sha(header.subarray(0, FIELDS)).copy(header, FIELDS);
  sha(body).copy(header, FIELDS + 32);
  return Buffer.concat([header, body]);
}

export type JournalFrame = {
  epoch: number;
  lsn: number;
  count: number;
  body: Buffer;
  end: number;
};

export async function readFrame(
  handle: FileHandle,
  offset: number,
  verifyHeader?: (epoch: number, lsn: number, count: number) => void,
): Promise<JournalFrame | "incomplete" | null> {
  const header = await readAt(handle, HEADER, offset);
  if (!header.length) return null;
  if (
    !header.subarray(0, 4).equals(MAGIC.subarray(0, Math.min(4, header.length)))
  )
    throw new Error("Invalid journal frame magic");
  if (header.length >= FIELDS) {
    const hash = header.subarray(FIELDS, FIELDS + 32);
    if (!hash.equals(sha(header.subarray(0, FIELDS)).subarray(0, hash.length)))
      throw new Error("Invalid journal header checksum");
  }
  if (header.length < FIELDS) return "incomplete";
  const size = header.readUInt32BE(24),
    epoch = Number(header.readBigUInt64BE(4)),
    lsn = Number(header.readBigUInt64BE(12)),
    count = header.readUInt32BE(20);
  if (
    !Number.isSafeInteger(epoch) ||
    !Number.isSafeInteger(lsn) ||
    !count ||
    size > MAX_FRAME
  )
    throw new Error("Invalid journal frame fields");
  verifyHeader?.(epoch, lsn, count);
  if (header.length < HEADER) return "incomplete";
  const body = await readAt(handle, size, offset + HEADER);
  if (body.length < size) return "incomplete";
  if (!sha(body).equals(header.subarray(FIELDS + 32)))
    throw new Error("Invalid journal body checksum");
  return { epoch, lsn, count, body, end: offset + HEADER + size };
}
