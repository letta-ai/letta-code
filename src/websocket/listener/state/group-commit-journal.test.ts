import { afterEach, expect, test } from "bun:test";
import {
  appendFile,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame } from "@/websocket/listener/state/journal-frame";
import { JournalLayout } from "@/websocket/listener/state/journal-layout";
import {
  ListenerStateStore,
  type StoreOptions,
} from "@/websocket/listener/state/listener-state-store";
import { writeAt } from "@/websocket/listener/state/state-files";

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
  expect(flushes).toBe(1);
  await s.close();
  await expect(s.durable(a)).rejects.toThrow();
});

test("partial ENOSPC retry overwrites the same offsets and a validated uncertain sync retries the barrier", async () => {
  const r = await root();
  let first = true,
    writePosition = -1,
    flushes = 0,
    releases = 0;
  const s = await start(r, {
    write: async (file, bytes, offset) => {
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
  expect(flushes).toBe(2);
  await s.close();
  const next = await start(r);
  expect(next.revision).toBe(1);
  expect(next.read("records", "a")?.value).toBe("once");
});

test("a persistent flush error rejects all affected tickets and fences subsequent effects", async () => {
  const s = await start(await root(), {
    sync: async () => {
      throw new Error("I/O error");
    },
  });
  const t = s.apply(0, [op("a", "v")]);
  await expect(s.durable(t)).rejects.toThrow("I/O error");
  expect(() => s.apply(1, [op("b", "v")])).toThrow("I/O error");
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
    if (kind === "torn") {
      const recovered = await start(r);
      expect(recovered.revision).toBe(1);
      expect((await stat(path)).size).toBe(size);
    } else await expect(start(r)).rejects.toThrow();
  }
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
  let accepted = 0;
  for (; accepted < 8192; accepted++) {
    try {
      s.apply(s.revision, [
        op("busy", String(accepted)),
        { table: "counter", key: "global", scope: "", value: String(accepted) },
      ]);
    } catch (error) {
      expect(String(error)).toContain("capacity");
      break;
    }
  }
  expect(accepted).toBeGreaterThan(0);
  expect(accepted).toBeLessThan(8192);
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
