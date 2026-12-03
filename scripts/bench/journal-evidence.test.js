import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { writeAt } from "@/websocket/listener/state/state-files";
import { journalEvidence } from "./journal-evidence.js";

test("the independent disk reader excludes an unmarked batch and follows staged rows across rotation", async () => {
  const root = await mkdtemp(join(tmpdir(), "bench-journal-"));
  const marker = Promise.withResolvers();
  const release = Promise.withResolvers();
  const baseUrl = "http://127.0.0.1:1234";
  const store = await ListenerStateStore.open({
    configRoot: join(root, "config"),
    serverUrl: baseUrl,
    io: {
      async write(file, bytes, offset) {
        if (bytes.readUInt32BE(20) === 0) {
          marker.resolve();
          await release.promise;
        }
        return writeAt(file, bytes, offset);
      },
    },
  });
  const read = () => journalEvidence(root, baseUrl, "turns");
  const value = JSON.stringify({ id: 1, body: "x".repeat(70 * 1024) });
  const row = { table: "turns", scope: "a", key: "a", value };
  try {
    const ticket = store.apply(0, [row]);
    await marker.promise;
    expect((await read()).size).toBe(0);
    release.resolve();
    await store.durable(ticket);
    expect((await read()).get("a")).toEqual(JSON.parse(value));
    await store.checkpoint();
    expect((await read()).get("a")).toEqual(JSON.parse(value));
    await store.durable(store.apply(ticket.lsn, [{ ...row, value: null }]));
    expect((await read()).size).toBe(0);
  } finally {
    release.resolve();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
