import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendFile,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeFrame,
  FRAME_HEADER_BYTES,
} from "@/websocket/listener/state/journal-frame";
import { JournalLayout } from "@/websocket/listener/state/journal-layout";
import {
  ListenerStateStore,
  type StoreOptions,
} from "@/websocket/listener/state/listener-state-store";
import { writeAt } from "@/websocket/listener/state/state-files";
import { ProcessLease } from "./process-lease";

const roots: string[] = [];
const stores: ListenerStateStore[] = [];
async function root(): Promise<string> {
  const r = await mkdtemp(join(tmpdir(), "listener-journal-"));
  roots.push(r);
  return r;
}
async function start(configRoot: string, io?: StoreOptions["io"]) {
  const store = await ListenerStateStore.open({
    configRoot,
    serverUrl: "test",
    leaseWaitMs: 30,
    io,
  });
  stores.push(store);
  return store;
}
function op(key: string, value: string | null) {
  return { table: "records", scope: key, key, value };
}
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => {});
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true });
});

test("one flush covers independent tickets and an idle scope reads through a stalled flush", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let flushes = 0;
  const s = await start(await root(), {
    sync: async (file) => {
      flushes++;
      entered.resolve();
      await release.promise;
      await file.sync();
    },
  });
  const a = s.apply(0, [op("a", "1")]),
    b = s.apply(1, [op("b", "2")]);
  expect(() => s.apply(0, [op("a", "stale")])).toThrow("revision");
  let handedOff = false;
  const pending = s.durable(b).then(() => {
    handedOff = true;
  });
  await entered.promise;
  await s.durable(s.scopeTicket("idle"));
  expect(handedOff).toBe(false);
  release.resolve();
  await Promise.all([s.durable(a), pending]);
  expect(flushes).toBe(2);
  await s.close();
  await expect(s.durable(a)).rejects.toThrow();
});

test("partial ENOSPC retry overwrites the same offsets and a failed sync rewrites identical bytes before the second barrier", async () => {
  const r = await root();
  let first = true,
    writePosition = -1,
    flushes = 0,
    releases = 0;
  const sequence: string[] = [];
  let original: Buffer | undefined;
  const s = await start(r, {
    write: async (file, bytes, offset) => {
      sequence.push("write");
      if (bytes.readUInt32BE(20) === 0) {
        expect(offset).toBe(writePosition + (original?.length ?? 0));
        return writeAt(file, bytes, offset);
      }
      if (original) expect(bytes).toEqual(original);
      else original = Buffer.from(bytes);
      if (first) {
        first = false;
        writePosition = offset;
        await file.write(bytes, 0, 9, offset);
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      }
      expect(offset).toBe(writePosition);
      const limited = {
        write: (buffer: Buffer, start: number, length: number, pos: number) =>
          file.write(buffer, start, Math.min(7, length), pos),
      };
      await writeAt(limited as typeof file, bytes, offset);
    },
    sync: async (file) => {
      sequence.push("sync");
      await file.sync();
      if (++flushes === 1) throw new Error("uncertain sync");
    },
    releaseReserve: async (error) => {
      expect((error as NodeJS.ErrnoException).code).toBe("ENOSPC");
      releases++;
      return true;
    },
  });
  await s.durable(s.apply(0, [op("a", "once")]));
  expect(releases).toBe(1);
  expect(flushes).toBe(3);
  expect(sequence).toEqual([
    "write",
    "write",
    "sync",
    "write",
    "sync",
    "write",
    "sync",
  ]);
  await s.close();
  const next = await start(r);
  expect(next.revision).toBe(1);
  expect(next.read("records", "a")?.value).toBe("once");
});

test("a persistent flush error rejects all affected tickets and fences subsequent effects", async () => {
  const startSync = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const writes: { offset: number; bytes: Buffer }[] = [];
  const failures: Error[] = [];
  const s = await start(await root(), {
    write: async (file, bytes, offset) => {
      writes.push({ offset, bytes: Buffer.from(bytes) });
      await writeAt(file, bytes, offset);
    },
    sync: async () => {
      startSync.resolve();
      await unblock.promise;
      throw new Error("I/O error");
    },
    onFatal: (error) => failures.push(error),
  });
  const a = s.durable(s.apply(0, [op("a", "v")]));
  await startSync.promise;
  const b = s.durable(s.apply(1, [op("b", "v")]));
  const waits = Promise.allSettled([a, b, s.checkpoint()]);
  unblock.resolve();
  expect((await waits).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
    "rejected",
  ]);
  expect(failures).toHaveLength(1);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(() => s.read("records", "a")).toThrow("I/O error");
  expect(() => [...s.scope("records", "a")]).toThrow("I/O error");
  expect(() => s.apply(2, [op("c", "v")])).toThrow("I/O error");
  await expect(s.close()).rejects.toThrow("I/O error");
});

test("replay drops only a truncated suffix and rejects corrupt complete frames and sequence gaps", async () => {
  for (const kind of ["torn", "header", "corrupt", "gap"]) {
    const r = await root(),
      s = await start(r);
    await s.durable(s.apply(0, [op("a", "v")]));
    const path = join(s.lease.directory, "segment-0");
    await s.close();
    const size = (await stat(path)).size;
    const frame = encodeFrame(
      1,
      kind === "gap" ? 3 : 2,
      1,
      Buffer.from(JSON.stringify([[op("b", "value")]])),
    );
    if (kind === "torn")
      await appendFile(path, frame.subarray(0, frame.length - 3));
    else {
      if (kind === "corrupt")
        frame.writeUInt8(
          frame.readUInt8(frame.length - 2) ^ 1,
          frame.length - 2,
        );
      if (kind === "header") frame.writeUInt8(frame.readUInt8(24) ^ 1, 24);
      await appendFile(path, frame);
      if (kind === "corrupt")
        await appendFile(
          path,
          encodeFrame(1, 3, 1, Buffer.from(JSON.stringify([[op("c", "v")]]))),
        );
    }
    if (kind === "torn" || kind === "header") {
      const recovered = await start(r);
      expect(recovered.revision).toBe(1);
      expect((await stat(path)).size).toBe(size);
    } else await expect(start(r)).rejects.toThrow();
  }
});

test("damage to an acknowledged final group fails closed while an unacknowledged torn append is dropped", async () => {
  const r = await root();
  let failing = false;
  const s = await start(r, {
    sync: async (file) => {
      if (failing) throw new Error("lost barrier");
      await file.sync();
    },
  });
  const dir = s.lease.directory,
    path = join(dir, "segment-0");
  await s.durable(s.apply(0, [op("one", "v")]));
  await s.durable(s.apply(1, [op("two", "v")]));
  const acknowledged = await readFile(path);
  failing = true;
  await expect(s.durable(s.apply(2, [op("three", "v")]))).rejects.toThrow(
    "lost barrier",
  );
  await s.close().catch(() => {});
  const torn = await readFile(path);
  expect(torn.length).toBeGreaterThan(acknowledged.length);
  torn.writeUInt8(torn.readUInt8(torn.length - 2) ^ 1, torn.length - 2);
  await writeFile(path, torn);
  const recovered = await start(r);
  expect(recovered.revision).toBe(2);
  expect(recovered.read("records", "three")).toBeUndefined();
  await recovered.close();
  expect(await readFile(path)).toEqual(acknowledged);

  const flip = (bytes: Buffer, at: number) => {
    const damaged = Buffer.from(bytes);
    damaged.writeUInt8(damaged.readUInt8(at) ^ 1, at);
    return damaged;
  };
  await writeFile(path, flip(acknowledged, acknowledged.length - 2));
  const resealed = await start(r);
  expect(resealed.revision).toBe(2);
  expect(resealed.read("records", "two")?.value).toBe("v");
  await resealed.close();

  const body = acknowledged.length - FRAME_HEADER_BYTES - 2;
  await writeFile(path, flip(acknowledged, body));
  await expect(start(r)).rejects.toThrow("interior");
  expect(await readFile(path)).toEqual(flip(acknowledged, body));

  await writeFile(path, acknowledged);
  const selector = join(dir, "manifest"),
    published = await readFile(selector);
  await writeFile(
    selector,
    flip(published, published.length - FRAME_HEADER_BYTES - 2),
  );
  await expect(start(r)).rejects.toThrow("interior");
});

test("compaction snapshots one durable cut while later mutations continue into the new segment", async () => {
  const r = await root(),
    s = await start(r);
  s.apply(0, [op("x", "old"), op("y", "old")]);
  const checkpoint = s.checkpoint();
  const after = s.apply(1, [op("x", "new"), op("y", null)]);
  await Promise.all([checkpoint, s.durable(after)]);
  await s.close();
  const next = await start(r);
  expect(next.revision).toBe(2);
  expect(next.read("records", "x")?.value).toBe("new");
  expect(next.read("records", "y")).toBeUndefined();
  await expect(next.durable(after)).rejects.toThrow("ticket");
  await next.checkpoint();
  await next.close();
  const reopened = await start(r);
  expect(reopened.revision).toBe(2);
});

test("unfinished rotation replays the sealed predecessor and refuses a missing or truncated sealed file", async () => {
  for (const fixture of ["complete", "missing", "truncated"]) {
    const r = await root(),
      s = await start(r);
    await s.durable(s.apply(0, [op("a", "x")]));
    const dir = s.lease.directory;
    await s.close();
    const layout = await JournalLayout.open(dir, async () => []);
    const path = join(dir, "segment-0");
    await layout.rotate(1, (await stat(path)).size, s.lease.owner.epoch);
    await layout.close();
    if (fixture === "missing") await rm(path);
    else if (fixture === "truncated") {
      const f = await open(path, "r+");
      await f.truncate((await f.stat()).size - 2);
      await f.close();
    }
    if (fixture === "complete") {
      const next = await start(r);
      expect(next.read("records", "a")?.value).toBe("x");
    } else await expect(start(r)).rejects.toThrow();
  }
});

test("torn selector chooses the prior complete publication and a bad snapshot checksum fails closed", async () => {
  const r = await root(),
    s = await start(r);
  await s.durable(s.apply(0, [op("a", "v")]));
  await s.checkpoint();
  const dir = s.lease.directory;
  await s.close();
  const path = join(dir, "manifest"),
    size = (await stat(path)).size;
  await appendFile(
    path,
    encodeFrame(0, 4, 1, Buffer.from("{}")).subarray(0, 20),
  );
  const next = await start(r);
  expect((await stat(path)).size).toBe(size);
  await next.close();
  const data = await readFile(join(dir, "snapshot-1"));
  data.writeUInt8(data.readUInt8(data.length - 1) ^ 1, data.length - 1);
  await writeFile(join(dir, "snapshot-1"), data);
  await expect(start(r)).rejects.toThrow("checksum");
});

test("scoped lookup leaves unopened neighboring namespaces and unrelated locks untouched", async () => {
  const r = await root(),
    s = await start(r);
  const neighbor = await ListenerStateStore.open({
    configRoot: r,
    serverUrl: "neighbor",
  });
  stores.push(neighbor);
  const held = join(neighbor.lease.directory, "unrelated.lock");
  await writeFile(held, "untouched");
  for (let i = 0; i < 64; i++)
    s.apply(s.revision, [op(`scope-${i}`, String(i))]);
  await s.durable(s.scopeTicket("scope-63"));
  expect([...s.scope("records", "scope-0")].map((x) => x.value)).toEqual(["0"]);
  expect(await readFile(held, "utf8")).toBe("untouched");
  expect(neighbor.revision).toBe(0);
});

test("a flood in one scope leaves admission capacity and exact tickets for another", async () => {
  const s = await start(await root());
  for (let n = 0; n < 512; n++) s.apply(s.revision, [op("busy", String(n))]);
  expect(s.canAdmit("busy")).toBe(false);
  expect(s.canAdmit("quiet")).toBe(true);
  s.apply(s.revision, [op("busy", "turn-write")]);
  const ticket = s.apply(s.revision, [op("quiet", "allowed")]);
  await s.durable(ticket);
  expect(s.read("records", "quiet")?.value).toBe("allowed");
});

test("a checksum-valid but noncontiguous header cannot be discarded as a torn append", async () => {
  const r = await root(),
    s = await start(r);
  await s.durable(s.apply(0, [op("a", "stable")]));
  const path = join(s.lease.directory, "segment-0");
  await s.close();
  const body = encodeFrame(
    1,
    4,
    1,
    Buffer.from(JSON.stringify([[op("b", "torn")]])),
  );
  await appendFile(path, body.subarray(0, -1));
  await expect(start(r)).rejects.toThrow("sequence");
});

test("a second spelling of the same config root has the same fence across attachment staging and handoff", async () => {
  const r = await root(),
    links = await root(),
    alias = join(links, "config");
  await symlink(r, alias, process.platform === "win32" ? "junction" : "dir");
  const store = await start(r);
  await expect(start(alias)).rejects.toThrow("still running");
  const staged = store.values.prepare("x".repeat(256 * 1024));
  await store.close();
  const value = await staged;
  if (typeof value === "string") throw new Error("Missing attachment");
  const directory = join(store.lease.directory, "attachments");
  expect(await readdir(directory)).toContain(value.sha256);
  const next = await start(alias);
  expect(next.lease.owner.epoch).toBe(store.lease.owner.epoch + 1);
  expect(await readdir(directory)).toEqual([]);
  await expect(store.values.prepare("late")).rejects.toThrow("closed");
});

test("an invalid staged reference leaves the first generation private and a corrected builder can retry", async () => {
  const location = await root();
  const config = { configRoot: location, serverUrl: "test" };
  await expect(
    ListenerStateStore.open({
      ...config,
      initial: async (values) => {
        const value = await values.prepare("v".repeat(100_000));
        if (typeof value === "string") throw new Error("Missing attachment");
        return [
          { ...op("a", null), value: { ...value, bytes: value.bytes + 1 } },
        ];
      },
    }),
  ).rejects.toThrow("length");
  const corrected = await ListenerStateStore.open({
    ...config,
    initial: async () => [op("a", "valid")],
  });
  stores.push(corrected);
  expect(corrected.read("records", "a")?.value).toBe("valid");
  expect(await readdir(corrected.values.directory)).toEqual([]);
});

test("a retired attachment is reclaimed after its durable cut while live rows, fresh stages and new references keep theirs", async () => {
  const r = await root(),
    s = await start(r);
  const stage = async (fill: string) => {
    const value = await s.values.prepare(fill.repeat(96 * 1024));
    if (typeof value === "string") throw new Error("Missing attachment");
    return value;
  };
  const retired = await stage("a"),
    live = await stage("b"),
    fresh = await stage("c");
  const files = async () => (await readdir(s.values.directory)).sort();
  await s.durable(
    s.apply(0, [
      { ...op("retired", null), value: retired },
      { ...op("live", null), value: live },
    ]),
  );
  await s.durable(s.apply(1, [op("retired", null)]));
  await s.checkpoint();
  expect(await files()).toEqual([live.sha256, fresh.sha256].sort());
  expect(() => s.apply(2, [{ ...op("stale", null), value: retired }])).toThrow(
    "Unstaged",
  );

  s.apply(2, [op("live", null)]);
  const revived = s.apply(3, [{ ...op("revived", null), value: live }]);
  await s.durable(revived);
  await s.checkpoint();
  expect(await files()).toEqual([live.sha256, fresh.sha256].sort());
  await s.close();
  const next = await start(r);
  expect(next.read("records", "revived")?.value).toEqual(live);
  expect(await readdir(next.values.directory)).toEqual([live.sha256]);
});

test("checkpoint releases the reserve and retries an ENOSPC during compaction", async () => {
  const r = await root();
  const full = Object.assign(new Error("snapshot full"), { code: "ENOSPC" });
  let released = false;
  const s = await start(r, {
    releaseReserve: async (error) => {
      expect(error).toBe(full);
      expect(released).toBe(false);
      released = true;
      return true;
    },
  });
  const finish = JournalLayout.prototype.finishCheckpoint;
  const compact = spyOn(JournalLayout.prototype, "finishCheckpoint");
  compact.mockImplementation(function (this: JournalLayout, cut) {
    return released ? finish.call(this, cut) : Promise.reject(full);
  });
  try {
    await s.durable(s.apply(0, [op("record", "data")]));
    await s.checkpoint();
    expect(released).toBe(true);
    expect(compact).toHaveBeenCalledTimes(2);
    await s.close();
    expect((await start(r)).read("records", "record")?.value).toBe("data");
  } finally {
    compact.mockRestore();
  }
});

test("checkpoint ENOSPC backs off while active commits and sealed recovery remain available", async () => {
  const r = await root();
  const s = await start(r);
  const fail = Object.assign(new Error("snapshot full"), { code: "ENOSPC" });
  const finishCheckpoint = JournalLayout.prototype.finishCheckpoint;
  const compact = spyOn(
    JournalLayout.prototype,
    "finishCheckpoint",
  ).mockRejectedValue(fail);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await s.durable(s.apply(0, [op("before", "a")]));
    await expect(s.checkpoint()).rejects.toThrow(fail.message);
    expect(s.failed).toBe(false);
    await s.durable(s.apply(1, [op("after", "b")]));
    await s.close();
    const restored = Promise.withResolvers<void>();
    compact.mockClear();
    compact.mockRejectedValueOnce(fail);
    compact.mockImplementation(function (this: JournalLayout, cut) {
      const finished = finishCheckpoint.call(this, cut);
      void finished.then(restored.resolve, restored.reject);
      return finished;
    });
    const next = await start(r);
    expect(next.read("records", "before")?.value).toBe("a");
    expect(next.read("records", "after")?.value).toBe("b");
    await next.durable(next.apply(2, [op("third", "c")]));
    watchdog = setTimeout(
      () =>
        restored.reject(new Error("Timed out waiting for checkpoint retry")),
      10_000,
    );
    await restored.promise;
    expect(compact).toHaveBeenCalledTimes(2);
    expect(next.failed).toBe(false);
    await next.close();
    expect((await start(r)).revision).toBe(3);
  } finally {
    clearTimeout(watchdog);
    compact.mockRestore();
  }
}, 20_000);

test("a private manifest without activation rebuilds from the current import", async () => {
  const r = await root();
  const s = await start(r);
  const dir = s.lease.directory;
  await s.close();
  await rm(join(dir, "ready"));
  const imported = await ListenerStateStore.open({
    configRoot: r,
    serverUrl: "test",
    initial: async () => [op("new", "changed")],
  });
  stores.push(imported);
  expect(imported.read("records", "new")?.value).toBe("changed");
});

test("a slow sync coalesces the following hundred scopes in a single byte-bounded frame", async () => {
  const first = Promise.withResolvers<void>();
  const counts: number[] = [];
  const s = await start(await root(), {
    write: async (file, bytes, offset) => {
      counts.push(bytes.readUInt32BE(20));
      await writeAt(file, bytes, offset);
    },
    sync: async (file) => {
      first.resolve();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await file.sync();
    },
  });
  const initial = s.durable(s.apply(0, [op("first", "v")]));
  await first.promise;
  const tickets = Array.from({ length: 100 }, (_, n) => {
    const scope = String(n);
    expect(s.canAdmit(scope)).toBe(true);
    return s.durable(s.apply(s.revision, [op(scope, "v")]));
  });
  await Promise.all([initial, ...tickets]);
  expect(counts).toEqual([1, 0, 100, 0]);
});

test("ENOSPC publishing a checkpoint selector restores the previous selector and permits another rotation", async () => {
  const r = await root();
  const store = await start(r);
  await store.durable(store.apply(0, [op("a", "data")]));
  const dir = store.lease.directory;
  await store.close();
  const layout = await JournalLayout.open(dir, async () => []);
  const manifest = join(dir, "manifest");
  const prior = await readFile(manifest);
  const handle = await open(manifest, "r+");
  const ino = (await handle.stat({ bigint: true })).ino;
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  const sync = prototype.sync;
  let remaining = 1;
  const injected = spyOn(prototype, "sync").mockImplementation(async function (
    this: typeof handle,
  ) {
    if (remaining && (await this.stat({ bigint: true })).ino === ino) {
      remaining--;
      throw Object.assign(new Error("selector full"), { code: "ENOSPC" });
    }
    return sync.call(this);
  });
  try {
    const end = (await stat(join(dir, "segment-0"))).size;
    await expect(layout.rotate(1, end, 1)).rejects.toThrow("selector full");
    expect(await readFile(manifest)).toEqual(prior);
    expect(layout.current.sealed).toBeUndefined();
    await layout.rotate(1, end, 1);
  } finally {
    injected.mockRestore();
    await handle.close();
    await layout.close();
  }
  const next = await start(r);
  expect(next.read("records", "a")?.value).toBe("data");
});

test("a full checkpoint returns the space from its unpublished snapshot to active writes", async () => {
  const r = await root();
  const store = await start(r);
  await store.durable(store.apply(0, [op("a", "x".repeat(60000))]));
  const slot = join(store.lease.directory, "snapshot-1");
  const handle = await open(slot, "r+");
  const ino = (await handle.stat({ bigint: true })).ino;
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  const sync = prototype.sync;
  const injected = spyOn(prototype, "sync").mockImplementation(async function (
    this: typeof handle,
  ) {
    if ((await this.stat({ bigint: true })).ino === ino)
      throw Object.assign(new Error("snapshot full"), { code: "ENOSPC" });
    await sync.call(this);
  });
  try {
    await expect(store.checkpoint()).rejects.toThrow("snapshot full");
    expect((await stat(slot)).size).toBe(0);
    await store.durable(store.apply(1, [op("b", "after")]));
  } finally {
    injected.mockRestore();
    await handle.close();
  }
});

test("startup can release the reserve once to persist the new owner", async () => {
  const configRoot = await root();
  const first = await start(configRoot);
  await first.durable(first.apply(0, [op("a", "prior")]));
  await first.close();
  const full = Object.assign(new Error("owner full"), { code: "ENOSPC" });
  const lease = spyOn(ProcessLease, "acquire").mockRejectedValueOnce(full);
  let releases = 0;
  try {
    const next = await start(configRoot, {
      releaseReserve: async (error) => {
        expect(error).toBe(full);
        releases++;
        return true;
      },
    });
    expect(lease).toHaveBeenCalledTimes(2);
    expect(releases).toBe(1);
    expect(next.read("records", "a")?.value).toBe("prior");
  } finally {
    lease.mockRestore();
  }
});

test.skipIf(process.platform !== "linux")(
  "startup rewrites both validated prefixes before making the store available",
  async () => {
    const r = await root();
    const store = await start(r);
    await store.durable(store.apply(0, [op("a", "value")]));
    const paths = ["segment-0", "manifest"].map((name) =>
      join(store.lease.directory, name),
    );
    await store.close();
    const original = await Promise.all(paths.map((path) => readFile(path)));
    for (const path of paths) await utimes(path, 1, 1);
    const reopened = await start(r);
    expect(reopened.revision).toBe(1);
    for (const path of paths)
      expect((await stat(path)).mtimeMs).toBeGreaterThan(1000);
    expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(
      original,
    );
  },
);

test("empty scope revisions retire only after their last tombstone becomes durable", async () => {
  const gate = Promise.withResolvers<void>();
  const store = await start(await root(), {
    sync: async (file) => {
      await gate.promise;
      await file.sync();
    },
  });
  const keys = Array.from({ length: 500 }, (_, i) => String(i));
  try {
    store.apply(
      0,
      keys.map((key) => op(key, "first")),
    );
    const cut = store.apply(
      1,
      keys.map((key) => op(key, null)),
    );
    expect(store.scopeTicket("1")).toEqual(cut);
    const revived = store.apply(2, [op("0", "again")]);
    gate.resolve();
    await store.durable(cut);
    await store.checkpoint();
    expect(store.scopeTicket("0")).toEqual(revived);
    expect(keys.slice(1).every((key) => store.scopeTicket(key).lsn === 0)).toBe(
      true,
    );
  } finally {
    gate.resolve();
  }
});
