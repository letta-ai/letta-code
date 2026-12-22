import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const hash = (bytes) => createHash("sha256").update(bytes).digest();
export function benchListenerScope(seed) {
  return `server-${hash(`bench-${seed}`).toString("hex").slice(0, 16)}`;
}

export function stateNamespace(baseUrl, scope) {
  return hash(scope ? `${baseUrl}\0${scope}` : baseUrl)
    .toString("hex")
    .slice(0, 24);
}

export function terminalNamespace(baseUrl, scope) {
  const base = Buffer.from(baseUrl).toString("base64url");
  return scope ? `${base}.${hash(scope).toString("hex").slice(0, 24)}` : base;
}

export async function verifyStorage(root, baseUrl, journal, scope) {
  const path = join(
    root,
    "config",
    "state",
    stateNamespace(baseUrl, scope),
    "listener-format",
  );
  const raw = await readFile(path, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const selector =
    raw === undefined ? { format: "legacy", generation: 0 } : JSON.parse(raw);
  if (
    selector.format !== (journal ? "journal" : "legacy") ||
    !Number.isSafeInteger(selector.generation) ||
    selector.generation < (journal ? 1 : 0)
  )
    throw Error("Listener format disagrees with the benchmark arm");
  return selector;
}

function* frames(bytes, openTail = false) {
  let offset = 0;
  while (offset < bytes.length) {
    const head = bytes.subarray(offset, offset + 92);
    if (head.length < 92 && openTail) return;
    if (
      head.toString("ascii", 0, 4) !== "LSJ1" ||
      !hash(head.subarray(0, 28)).equals(head.subarray(28, 60))
    )
      throw Error("Invalid journal evidence header");
    const size = head.readUInt32BE(24);
    const body = bytes.subarray(offset + 92, offset + 92 + size);
    if (body.length < size && openTail) return;
    if (body.length !== size || !hash(body).equals(head.subarray(60)))
      throw Error("Invalid journal evidence checksum");
    offset += 92 + size;
    yield {
      count: head.readUInt32BE(20),
      lsn: Number(head.readBigUInt64BE(12)),
      epoch: Number(head.readBigUInt64BE(4)),
      body,
      end: offset,
    };
  }
}

function* committed(bytes, { base = 0, id, end, lsn: sealedCut } = {}) {
  let pending,
    cut = base,
    lastEpoch = 0;
  for (const frame of frames(bytes, end === undefined)) {
    if (id !== undefined) {
      if (
        frame.body.toString() !== id ||
        frame.lsn !== base ||
        frame.epoch !== 0 ||
        frame.count !== 1
      )
        throw Error("Journal evidence segment identity mismatch");
      id = undefined;
    } else if (frame.count) {
      if (pending || frame.lsn !== cut + 1 || frame.epoch < lastEpoch)
        throw Error("Journal evidence sequence gap");
      pending = frame;
    } else {
      if (
        !pending ||
        frame.body.length ||
        frame.epoch !== pending.epoch ||
        frame.lsn !== cut + pending.count
      )
        throw Error("Invalid journal evidence commit record");
      yield pending;
      cut = frame.lsn;
      lastEpoch = frame.epoch;
      pending = undefined;
    }
  }
  if (
    id !== undefined ||
    (end !== undefined &&
      (pending || bytes.length !== end || cut !== sealedCut))
  )
    throw Error("Incomplete sealed journal evidence");
}

export async function journalEvidence(root, baseUrl, table, scope) {
  const dir = join(
    root,
    "config",
    "state",
    stateNamespace(baseUrl, scope),
    "listener-journal",
  );
  const manifest = () => readFile(join(dir, "manifest"));
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await manifest();
    const manifestFrame = [...committed(before)].at(-1);
    if (!manifestFrame) throw Error("Missing committed journal manifest");
    const { snapshot, sealed, active } = JSON.parse(manifestFrame.body);
    const rows = new Map();
    const apply = (op) => {
      if (op.table !== table) return;
      if (op.value === null) rows.delete(op.key);
      else rows.set(op.key, op.value);
    };
    try {
      const bytes = await readFile(join(dir, `snapshot-${snapshot.slot}`));
      if (hash(bytes).toString("hex") !== snapshot.hash)
        throw Error("Journal evidence snapshot checksum mismatch");
      let count = 0;
      for (const frame of frames(bytes)) {
        const ops = JSON.parse(frame.body);
        if (ops.length !== frame.count || frame.lsn !== count + 1)
          throw Error("Journal evidence snapshot gap");
        for (const op of ops) apply(op);
        count += ops.length;
      }
      if (count !== snapshot.count)
        throw Error("Journal evidence snapshot count mismatch");
      for (const segment of [sealed, active].filter(Boolean)) {
        const bytes = await readFile(join(dir, `segment-${segment.slot}`));
        for (const frame of committed(bytes, segment)) {
          const transactions = JSON.parse(frame.body);
          if (transactions.length !== frame.count)
            throw Error("Journal evidence transaction count mismatch");
          for (const ops of transactions) for (const op of ops) apply(op);
        }
      }
      for (const [key, value] of rows) {
        let text = value;
        if (typeof value !== "string") {
          const bytes = await readFile(join(dir, "attachments", value.sha256));
          if (
            bytes.length !== value.bytes ||
            hash(bytes).toString("hex") !== value.sha256
          )
            throw Error("Journal evidence attachment checksum mismatch");
          text = bytes.toString();
        }
        rows.set(key, JSON.parse(text));
      }
      if (before.equals(await manifest())) return rows;
    } catch (error) {
      if (before.equals(await manifest())) throw error;
    }
  }
  throw Error("Journal rotated during each benchmark evidence read");
}
