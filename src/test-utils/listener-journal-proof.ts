import type { FileHandle } from "node:fs/promises";
import { readFrame } from "@/websocket/listener/state/journal-frame";
import type { StateOp } from "@/websocket/listener/state/journal-values";

export async function readCommittedTurnGroup(file: FileHandle, offset: number) {
  const frame = await readFrame(file, offset);
  if (!frame || frame === "incomplete") return;
  if (offset === 0) return { ops: [] as StateOp[][], end: frame.end };
  const marker = await readFrame(file, frame.end);
  if (!marker || marker === "incomplete") return;
  if (
    !frame.count ||
    marker.count ||
    marker.epoch !== frame.epoch ||
    marker.lsn !== frame.lsn + frame.count - 1
  )
    throw new Error("Missing transaction commit record");
  const ops = JSON.parse(frame.body.toString()) as StateOp[][];
  if (ops.length !== frame.count) throw new Error("Invalid transaction count");
  return { ops, end: marker.end };
}
