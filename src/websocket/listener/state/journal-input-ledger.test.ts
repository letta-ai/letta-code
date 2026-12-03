import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getOrCreateScopedRuntime,
  promotePreparedInputTerminals,
} from "@/websocket/listener/conversation-runtime";
import { createCurrentDurableLockOwner } from "@/websocket/listener/durable-file-lock";
import {
  commitAdmittedInput,
  createAcceptedInputDispositionLedger,
  getInputDisposition,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { rollbackInputDisposition } from "@/websocket/listener/input-disposition-rollback";
import {
  type DurableStore,
  dispositionKey,
  emptyDurableStore,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
} from "@/websocket/listener/input-disposition-schema";
import { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { getConversationRuntimeKey } from "@/websocket/listener/runtime";
import { InputJournalCodec } from "@/websocket/listener/state/input-journal-codec";
import {
  exportInputLedger,
  importInputLedger,
} from "@/websocket/listener/state/input-journal-import";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import {
  ListenerStateStore,
  type StoreOptions,
} from "@/websocket/listener/state/listener-state-store";
import { listenerJournalDirectory } from "@/websocket/listener/state/state-files";
import { createTurnFinishedStore } from "@/websocket/listener/turn-finished-replay";
import type { DurableQueuedInput } from "@/websocket/listener/types";

const roots: string[] = [];
const stores: ListenerStateStore[] = [];
async function scratch() {
  const path = await mkdtemp(join(tmpdir(), "listener-inputs-"));
  roots.push(path);
  return path;
}
async function start(root: string, initial?: StoreOptions["initial"]) {
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "fixture",
    initial,
  });
  stores.push(store);
  const listener = createRuntime();
  listener.acceptedInputDispositionLedger =
    createAcceptedInputDispositionLedger({
      persistentPath: join(root, "input-dispositions-v2.json"),
    });
  const journal = await JournalInputLedger.attach(
    store,
    listener.acceptedInputDispositionLedger,
  );
  await journal.retirePriorReservations();
  const runtime = getOrCreateScopedRuntime(listener, "agent", "s0");
  return { store, journal, runtime };
}
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => {});
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true });
});

function marker(data: DurableStore, scope: string, id: string) {
  const key = dispositionKey(scope, { domain: "input", id });
  data.entries[key] = {
    runtimeKey: scope,
    generation: ++data.nextGeneration,
    disposition: "started",
    acceptedAt: Date.now(),
    expiresAt: Date.now() + 3600000,
    replayCompleted: true,
  };
  return key;
}

test("scope and server count reservations, exclude quarantines, and reclaim exactly the matching generation", async () => {
  const data = emptyDurableStore();
  for (let n = 0; n < MAX_ACCEPTED_INPUT_DISPOSITIONS - 1; n++)
    marker(
      data,
      getConversationRuntimeKey("agent", `s${Math.floor(n / 4096)}`),
      String(n),
    );
  const s0 = getConversationRuntimeKey("agent", "s0");
  const qkey = marker(data, s0, "quarantine"),
    row = data.entries[qkey];
  if (!row) throw new Error("Missing quarantine");
  row.expiresAt = Number.MAX_SAFE_INTEGER;
  row.legacyAuthorityQuarantine = {
    scope: { agentId: "agent", conversationId: "s0" },
    recoveryLineageId: "line",
    interruptedRevision: "rev",
    expiresAt: row.expiresAt,
  };
  const { runtime, store, journal } = await start(await scratch(), (values) =>
    new InputJournalCodec(values).import(data),
  );
  const id = { domain: "input" as const, id: "extra" };
  expect(reserveInputDisposition(runtime, id).kind).toBe("full");
  const spare = getOrCreateScopedRuntime(runtime.listener, "agent", "s15");
  const held = reserveInputDisposition(spare, id);
  expect(held.kind).toBe("reserved");
  if (held.kind !== "reserved") throw new Error("Missing reservation");
  const other = getOrCreateScopedRuntime(runtime.listener, "agent", "new");
  expect(reserveInputDisposition(other, id).kind).toBe("full");
  rollbackInputDisposition(spare, { ...held.reservation, generation: 0 });
  expect(reserveInputDisposition(other, id).kind).toBe("full");
  rollbackInputDisposition(spare, held.reservation);
  const again = reserveInputDisposition(other, id);
  expect(again.kind).toBe("reserved");
  if (again.kind === "reserved")
    expect(again.reservation.generation).toBeGreaterThan(
      held.reservation.generation,
    );
  const neighboringScope = getConversationRuntimeKey("agent", "s2");
  const neighbor = dispositionKey(neighboringScope, {
    domain: "input",
    id: "8192",
  });
  journal.transact(
    (data) => {
      const entry = data.entries[neighbor];
      if (!entry) throw new Error("Missing neighboring row");
      entry.expiresAt = Date.now() - 1;
      return { result: undefined, changed: true };
    },
    () => false,
    neighboringScope,
  );
  expect(getInputDisposition(runtime, { domain: "input", id: "0" })).toBe(
    "started",
  );
  expect(store.read("inputs", neighbor)).toBeDefined();
  expect(
    reserveInputDisposition(other, { domain: "input", id: "reclaimed" }).kind,
  ).toBe("reserved");
  expect(store.read("inputs", neighbor)).toBeUndefined();
  await store.durable(store.scopeTicket(other.key));
  expect(
    journal.snapshot().entries[qkey]?.legacyAuthorityQuarantine,
  ).toBeDefined();
}, 60000);

test("a 21 MiB queued input stages in a separate file and the exact durable limit rejects one more byte", async () => {
  const root = await scratch(),
    { store, runtime } = await start(root);
  const identity = { domain: "input" as const, id: "large" };
  const payload: DurableQueuedInput = {
    scope: { agentId: "agent", conversationId: "s0" },
    identity,
    incoming: {
      type: "message",
      agentId: "agent",
      conversationId: "s0",
      messages: [{ role: "user", content: "" }],
      durableInputIdentities: [identity],
    },
  };
  const fixed = Buffer.byteLength(JSON.stringify(payload));
  payload.incoming.messages = [
    {
      role: "user",
      content: "x".repeat(MAX_DURABLE_QUEUED_INPUT_BYTES - fixed),
    },
  ];
  const reserved = reserveInputDisposition(runtime, identity);
  if (reserved.kind !== "reserved") throw new Error("Expected reservation");
  expect(
    await commitAdmittedInput(runtime, reserved.reservation, "queued", {
      incoming: payload.incoming,
    }),
  ).toBe(true);
  const dir = store.lease.directory;
  await store.durable(store.scopeTicket(runtime.key));
  expect((await readFile(join(dir, "segment-0"))).length).toBeLessThan(2048);
  const [attachment] = await readdir(join(dir, "attachments"));
  expect(attachment).toMatch(/^[0-9a-f]{64}$/);
  const excess = { domain: "input" as const, id: "extra" };
  const over = reserveInputDisposition(runtime, excess);
  if (over.kind !== "reserved") throw new Error("Expected reservation");
  const message = payload.incoming.messages[0];
  if (!message || !("content" in message)) throw new Error("Missing input");
  message.content = `${String(message.content)}x`;
  expect(
    await commitAdmittedInput(runtime, over.reservation, "queued", {
      incoming: payload.incoming,
    }),
  ).toBe(false);
  await writeFile(join(dir, "attachments", ".stage-unreferenced"), "orphan");
  await store.close();
  const next = await start(root);
  expect(getInputDisposition(next.runtime, identity)).toBe("queued");
  expect(await readdir(join(dir, "attachments"))).toEqual([
    attachment as string,
  ]);
}, 30000);

test("logical 128 MiB limit includes referenced payload bytes and rolls back only the failing transaction", async () => {
  const { store, runtime } = await start(await scratch());
  const content = "x".repeat(20 * 1024 * 1024);
  for (let n = 0; n < 7; n++) {
    const identity = { domain: "input" as const, id: `bytes-${n}` };
    const reserved = reserveInputDisposition(runtime, identity);
    if (reserved.kind !== "reserved") throw new Error("Expected reservation");
    const committed = await commitAdmittedInput(
      runtime,
      reserved.reservation,
      "queued",
      {
        incoming: {
          type: "message",
          agentId: "agent",
          conversationId: "s0",
          messages: [{ role: "user", content }],
        },
      },
    );
    expect(committed).toBe(n < 6);
    if (!committed) rollbackInputDisposition(runtime, reserved.reservation);
    await store.durable(store.scopeTicket(runtime.key));
  }
  expect(getInputDisposition(runtime, { domain: "input", id: "bytes-0" })).toBe(
    "queued",
  );
  expect(
    getInputDisposition(runtime, { domain: "input", id: "bytes-6" }),
  ).toBeUndefined();
}, 60000);

test("verified import and reverse export retain opaque routing, expiry, generations and source bytes", async () => {
  const root = await scratch(),
    source = join(root, "offline.json"),
    data = emptyDurableStore(),
    scope = getConversationRuntimeKey("agent", "s0");
  const identity = { domain: "input" as const, id: "tracked" };
  const key = marker(data, scope, identity.id);
  const row = data.entries[key];
  if (!row) throw new Error("Missing import marker");
  delete row.replayCompleted;
  row.disposition = "queued";
  const incoming = {
    type: "message" as const,
    agentId: "agent",
    conversationId: "s0",
    messages: [{ role: "user" as const, content: "text" }],
    routingContexts: [{ key: "opaque", nested: { v: [1, 2] } }],
    terminalConsumerIds: ["c"],
  };
  row.queuedInput = {
    scope: { agentId: "agent", conversationId: "s0" },
    identity,
    incoming,
  };
  const sourceText = JSON.stringify(data);
  await writeFile(source, sourceText);
  const { journal, store, runtime } = await start(root, (values) =>
    importInputLedger(source, values),
  );
  expect(getInputDisposition(runtime, identity)).toBe("queued");
  const expiredId = { domain: "input" as const, id: "expired" };
  journal.transact(
    (s) => {
      const k = marker(s, scope, expiredId.id);
      const e = s.entries[k];
      if (e) e.expiresAt = Date.now() - 1;
      return { result: undefined, changed: true };
    },
    () => false,
  );
  expect(getInputDisposition(runtime, expiredId)).toBeUndefined();
  const target = join(root, "reverse.json");
  await exportInputLedger(journal, target);
  const exported = JSON.parse(await readFile(target, "utf8"));
  expect(exported.entries[key]).toEqual(data.entries[key]);
  expect(exported.nextGeneration).toBe(data.nextGeneration + 1);
  await expect(exportInputLedger(journal, target)).rejects.toThrow("exists");
  expect(await readFile(source, "utf8")).toBe(sourceText);
  await store.close();
  const reopened = await start(root, () => {
    throw new Error("Reimported");
  });
  expect(reopened.journal.snapshot().entries[key]).toEqual(data.entries[key]);
});

test("invalid import cannot publish a selector and a resumed builder imports exactly once", async () => {
  const root = await scratch(),
    path = join(root, "offline.json");
  await writeFile(path, '{"version":4,"entries":{}}');
  await expect(
    start(root, (values) => importInputLedger(path, values)),
  ).rejects.toThrow();
  const data = emptyDurableStore();
  marker(data, getConversationRuntimeKey("agent", "s0"), "valid");
  await writeFile(path, JSON.stringify(data));
  const { runtime } = await start(root, (values) =>
    importInputLedger(path, values),
  );
  expect(getInputDisposition(runtime, { domain: "input", id: "valid" })).toBe(
    "started",
  );
});

test("a rejected import leaves the selector private for a corrected export", async () => {
  const root = await scratch(),
    source = join(root, "offline.json");
  const scope = getConversationRuntimeKey("agent", "s0");
  const data = emptyDurableStore();
  const key = marker(data, scope, "future");
  const row = data.entries[key];
  if (!row) throw new Error("Missing input");
  row.generation++;
  await writeFile(source, JSON.stringify(data));
  await expect(
    start(root, (values) => importInputLedger(source, values)),
  ).rejects.toThrow("generation");
  const dir = await listenerJournalDirectory(root, "fixture");
  expect(await readdir(dir)).not.toContain("ready");
  expect((await readFile(join(dir, "manifest"))).length).toBe(0);
  row.generation--;
  for (let n = 0; n < 4096; n++) marker(data, scope, `full-${n}`);
  await writeFile(source, JSON.stringify(data));
  await expect(
    start(root, (values) => importInputLedger(source, values)),
  ).rejects.toThrow("capacity");
  expect(await readdir(dir)).not.toContain("ready");
  delete data.entries[key];
  await writeFile(source, JSON.stringify(data));
  const { journal } = await start(root, (values) =>
    importInputLedger(source, values),
  );
  expect(Object.keys(journal.snapshot().entries)).toHaveLength(4096);
}, 30000);

test("opening a scoped replay leaves an unopened neighbor's prepared terminal, expired disposition and sidecars untouched", async () => {
  const root = await scratch();
  const data = emptyDurableStore(),
    neighbor = { agentId: "agent", conversationId: "neighbor" };
  const key = getConversationRuntimeKey(
    neighbor.agentId,
    neighbor.conversationId,
  );
  const ownScope = { agentId: "agent", conversationId: "s0" };
  const ownKey = getConversationRuntimeKey(
    ownScope.agentId,
    ownScope.conversationId,
  );
  const aliasKey = marker(data, ownKey, "alias");
  const alias = data.entries[aliasKey];
  const local = data.entries[marker(data, ownKey, "prepared")];
  if (!alias || !local) throw new Error("Missing local input");
  alias.expiresAt = Date.now() - 5000;
  local.preparedTerminal = {
    scope: ownScope,
    message: {
      type: "turn_finished",
      turn_id: "local",
      stop_reason: "end_turn",
    },
    owner: { connectionId: null, canRotate: false, lineageId: null },
  };
  const expired = marker(data, key, "expired"),
    prepared = marker(data, key, "prepared");
  const completed = data.entries[expired],
    pending = data.entries[prepared];
  if (!completed || !pending) throw new Error("Missing input");
  completed.expiresAt = Date.now() - 5000;
  pending.preparedTerminal = {
    scope: neighbor,
    inputDispositionKeys: [aliasKey],
    message: {
      type: "turn_finished",
      turn_id: "neighbor-turn",
      stop_reason: "end_turn",
    },
    owner: { connectionId: null, canRotate: false, lineageId: null },
  };
  const { journal, store, runtime } = await start(root, (values) =>
    new InputJournalCodec(values).import(data),
  );
  let sidecarScans = 0;
  const interrupted = {
    ...createInterruptedTurnStore(),
    listRecoverySidecars: () => {
      sidecarScans++;
      return [];
    },
  };
  const before = store.scopeTicket(key);
  expect(
    promotePreparedInputTerminals(
      runtime.listener,
      createTurnFinishedStore(),
      { agentId: runtime.agentId, conversationId: runtime.conversationId },
      interrupted,
    ),
  ).toBe(1);
  expect(sidecarScans).toBe(0);
  expect(runtime.listener.conversationRuntimes.has(key)).toBe(false);
  expect(store.scopeTicket(key)).toEqual(before);
  expect(journal.snapshot().entries[aliasKey]?.expiresAt).toBeGreaterThan(
    Date.now(),
  );
  expect(journal.snapshot().entries[expired]).toEqual(completed);
  expect(journal.snapshot().entries[prepared]?.preparedTerminal).toEqual(
    pending.preparedTerminal,
  );
});

test("import refuses an exact live legacy reservation before publishing", async () => {
  const root = await scratch(),
    source = join(root, "offline.json");
  const data = emptyDurableStore(),
    scope = getConversationRuntimeKey("agent", "s0");
  const key = dispositionKey(scope, { domain: "input", id: "held" });
  data.nextGeneration = 1;
  data.reservations[key] = {
    ...createCurrentDurableLockOwner()(),
    runtimeKey: scope,
    generation: 1,
  };
  await writeFile(source, JSON.stringify(data));
  await expect(
    start(root, (values) => importInputLedger(source, values)),
  ).rejects.toThrow("live reservation");
  const dir = await listenerJournalDirectory(root, "fixture");
  expect(await readdir(dir)).not.toContain("ready");
});
