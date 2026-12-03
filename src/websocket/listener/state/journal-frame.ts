import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { readAt } from "@/websocket/listener/state/state-files";

const MAGIC = Buffer.from("LSJ1");
const FIELDS = 28;
export const FRAME_HEADER_BYTES = FIELDS + 64;
class DamagedFrame extends Error {}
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
  const header = frameHeader(epoch, lsn, count, body.length, sha(body));
  return Buffer.concat([header, body]);
}

export function encodeCommit(epoch: number, lsn: number): Buffer {
  return buildHeader(epoch, lsn, 0, 0, sha(Buffer.alloc(0)));
}

export function frameHeader(
  epoch: number,
  lsn: number,
  count: number,
  length: number,
  bodyHash: Buffer,
): Buffer {
  if (length > MAX_FRAME || count < 1)
    throw new Error("Journal frame too large or empty");
  return buildHeader(epoch, lsn, count, length, bodyHash);
}

function buildHeader(
  epoch: number,
  lsn: number,
  count: number,
  length: number,
  bodyHash: Buffer,
): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  MAGIC.copy(header);
  header.writeBigUInt64BE(BigInt(epoch), 4);
  header.writeBigUInt64BE(BigInt(lsn), 12);
  header.writeUInt32BE(count, 20);
  header.writeUInt32BE(length, 24);
  sha(header.subarray(0, FIELDS)).copy(header, FIELDS);
  bodyHash.copy(header, FIELDS + 32);
  return header;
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
  const header = await readAt(handle, FRAME_HEADER_BYTES, offset);
  if (!header.length) return null;
  if (
    !header.subarray(0, 4).equals(MAGIC.subarray(0, Math.min(4, header.length)))
  )
    throw new DamagedFrame("Invalid journal frame magic");
  if (header.length >= FIELDS) {
    const hash = header.subarray(FIELDS, FIELDS + 32);
    if (!hash.equals(sha(header.subarray(0, FIELDS)).subarray(0, hash.length)))
      throw new DamagedFrame("Invalid journal header checksum");
  }
  if (header.length < FIELDS + 32) return "incomplete";
  const size = header.readUInt32BE(24),
    epoch = Number(header.readBigUInt64BE(4)),
    lsn = Number(header.readBigUInt64BE(12)),
    count = header.readUInt32BE(20);
  if (
    !Number.isSafeInteger(epoch) ||
    !Number.isSafeInteger(lsn) ||
    (!count && size > 0) ||
    size > MAX_FRAME
  )
    throw new Error("Invalid journal frame fields");
  verifyHeader?.(epoch, lsn, count);
  if (header.length < FRAME_HEADER_BYTES) return "incomplete";
  const body = await readAt(handle, size, offset + FRAME_HEADER_BYTES);
  if (body.length < size) return "incomplete";
  if (!sha(body).equals(header.subarray(FIELDS + 32)))
    throw new DamagedFrame("Invalid journal body checksum");
  return { epoch, lsn, count, body, end: offset + FRAME_HEADER_BYTES + size };
}

async function hasLaterHeader(
  file: FileHandle,
  offset: number,
  last: number,
): Promise<boolean> {
  let overlap = Buffer.alloc(0);
  for (;;) {
    const chunk = await readAt(file, 64 * 1024, offset);
    if (!chunk.length) return false;
    const bytes = Buffer.concat([overlap, chunk]);
    for (
      let at = bytes.indexOf(MAGIC);
      at >= 0 && at + FIELDS + 32 <= bytes.length;
      at = bytes.indexOf(MAGIC, at + 1)
    ) {
      const fields = bytes.subarray(at, at + FIELDS);
      if (
        fields.readBigUInt64BE(12) > BigInt(last) &&
        sha(fields).equals(bytes.subarray(at + FIELDS, at + FIELDS + 32))
      )
        return true;
    }
    overlap = Buffer.from(bytes.subarray(-(FIELDS + 31)));
    offset += chunk.length;
  }
}

export async function readOpenFrame(
  file: FileHandle,
  offset: number,
  last: number,
  verifyHeader: (epoch: number, lsn: number, count: number) => void,
): Promise<JournalFrame | null> {
  try {
    const frame = await readFrame(file, offset, verifyHeader);
    if (frame !== "incomplete") return frame;
  } catch (error) {
    if (!(error instanceof DamagedFrame)) throw error;
  }
  if (await hasLaterHeader(file, offset + 1, last))
    throw new Error("Damaged interior journal frame");
  await file.truncate(offset);
  return null;
}
