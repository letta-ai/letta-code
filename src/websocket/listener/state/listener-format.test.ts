import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import {
  createAcceptedInputDispositionLedger,
  rememberInputDisposition,
} from "@/websocket/listener/input-disposition";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { InputJournalCodec } from "@/websocket/listener/state/input-journal-codec";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import { exportListenerState } from "@/websocket/listener/state/legacy-export";
import {
  type ImportPoint,
  legacyStores,
} from "@/websocket/listener/state/legacy-fences";
import { openListenerNamespace } from "@/websocket/listener/state/legacy-import";
import * as formatFiles from "@/websocket/listener/state/listener-format";
import {
  type ListenerNamespace,
  listenerNamespace,
  pathInfo,
  readListenerFormat,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import { digest } from "@/websocket/listener/state/state-files";
import { journalTurnScope } from "@/websocket/listener/state/turn-scope";
import { createTurnFinishedStore } from "@/websocket/listener/turn-finished-replay";
import { putTerminal } from "@/websocket/listener/turn-finished-rules";

const run = promisify(execFile);
const serverUrl = "https://listener.example.com";
let seed: string;
const roots: string[] = [];
async function legacy(action: string, ns: ListenerNamespace) {
  const bundle = process.env.LETTA_TEST_LEGACY_STORE_BUNDLE;
  await run(
    bundle ? "node" : process.execPath,
    [
      bundle ?? resolve("scripts/integration/listener-legacy-state-fixture.ts"),
      action,
      ns.ledger,
      ns.turns,
      ns.terminals,
    ],
    {
      env: {
        ...process.env,
        LETTA_CONFIG_DIR: ns.root,
        LETTA_BASE_URL: serverUrl,
      },
      timeout: 15000,
    },
  );
}
beforeAll(async () => {
  seed = await mkdtemp(join(tmpdir(), "legacy-source-"));
  await legacy("seed", listenerNamespace(seed, serverUrl));
}, 20000);
afterAll(async () => {
  if (seed) await rm(seed, { force: true, recursive: true });
});
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { force: true, recursive: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "format-"));
  roots.push(root);
  await cp(seed, root, { recursive: true });
  const ns = listenerNamespace(root, serverUrl);
  const options = { configRoot: root, serverUrl, enabled: true };
  return { ns, options };
}
async function sources(ns: ListenerNamespace) {
  const hashes: Record<string, string> = {
    ledger: digest(await readFile(ns.ledger)),
  };
  for (const table of ["turns", "terminals"] as const)
    for (const name of await readdir(ns[table]))
      hashes[`${table}/${name}`] = digest(
        await readFile(join(ns[table], name)),
      );
  return hashes;
}
async function killed(
  ns: ListenerNamespace,
  action: "export" | "import",
  point: string,
) {
  const result = await run(
    process.execPath,
    [
      "scripts/integration/listener-format-crash-fixture.ts",
      ns.root,
      serverUrl,
      action,
      point,
    ],
    { timeout: 60_000 },
  ).then(
    () => undefined,
    (
      error: Error & { signal?: string | null; code?: number; stdout?: string },
    ) => error,
  );
  expect(result?.stdout?.trim().split(/\r?\n/)).toContain(
    `listener cut ${point}`,
  );
  expect(
    (typeof result?.code === "number" && result.code !== 0) || !!result?.signal,
  ).toBe(true);
}

for (const version of [2, 3, 4])
  test(`imports legacy ledger v${version}, live claims and exact turn evidence once`, async () => {
    const { ns, options } = await fixture();
    const source = JSON.parse(await readFile(ns.ledger, "utf8"));
    source.version = version;
    for (const entry of Object.values(source.entries) as {
      queuedInput?: {
        identity?: unknown;
        incoming: { durableInputIdentities?: unknown };
      };
    }[]) {
      if (version === 2 && entry.queuedInput) {
        delete entry.queuedInput.identity;
        delete entry.queuedInput.incoming.durableInputIdentities;
      }
    }
    const completedKey = JSON.stringify([
      "agent:agent-test::conversation:conv-legacy",
      "input",
      "expired",
    ]);
    const key = Object.keys(source.entries).find((k) =>
      k.includes('"legacy-input"'),
    );
    if (!key) throw new Error("Missing legacy input");
    source.entries[completedKey] = {
      ...source.entries[key],
      disposition: "started",
      queuedInput: undefined,
      replayCompleted: true,
      expiresAt: 1,
    };
    await writeFile(ns.ledger, JSON.stringify(source));
    const [terminalName] = await readdir(ns.terminals);
    if (!terminalName) throw new Error("Missing source terminal");
    const terminalPath = join(ns.terminals, terminalName);
    const terminals = JSON.parse(await readFile(terminalPath, "utf8"));
    terminals.terminals.push({
      ...terminals.terminals[0],
      id: "expired-terminal",
      createdAt: 1,
    });
    await writeDurableJson(terminalPath, terminals);
    const hashes = await sources(ns);
    const store = await openListenerNamespace(options);
    if (!store) throw new Error("Missing journal");
    try {
      const data = await new InputJournalCodec(store.values).decode(store);
      expect(data.nextGeneration).toBe(source.nextGeneration);
      expect(Object.keys(data.entries)).toHaveLength(2);
      expect(data.entries[completedKey]).toBeUndefined();
      expect(data.entries[key]?.queuedInput?.identity.id).toBe("legacy-input");
      expect(
        Object.values(data.entries).filter((e) => e.legacyAuthorityQuarantine),
      ).toHaveLength(1);
      const iscope = journalTurnScope("agent-test", "conv-record");
      const turns = journalTurns(store);
      await turns.materialize(iscope);
      const file = JSON.parse(
        await readFile(
          join(`${ns.turns}.imported-1`, "agent-test_conv-record.json"),
          "utf8",
        ),
      );
      expect(
        turns.turns.reader("agent-test", "conv-record").mainOrThrow(),
      ).toEqual(file);
      expect(turns.sidecars(iscope)[0]?.revision).toBe("sidecar");
      expect(
        turns.terminals.reader("agent-test", "conv-legacy").get()?.terminals[0]
          ?.claim?.connectionId,
      ).toBe("conn-legacy");
      expect(
        JSON.parse(await readFile(join(ns.journal, "import-report"), "utf8")),
      ).toEqual({
        counts: {
          inputs: 2,
          reservations: 0,
          turns: 1,
          lineages: 1,
          terminals: 1,
        },
        sources: hashes,
      });
    } finally {
      await store.close();
    }
    await expect(
      openListenerNamespace({ ...options, enabled: false }),
    ).rejects.toThrow("requires the listener journal");
    await (
      await openListenerNamespace({
        ...options,
        step: () => {
          throw new Error("Unexpected second import");
        },
      })
    )?.close();
  });

for (const point of [
  "before-fence",
  "ledger-linked",
  "ledger",
  "turns-moved",
  "turns",
  "terminals-moved",
  "terminals",
  "import",
  "snapshot",
  "installed",
  "selector",
  "ready",
  "ledger-archived",
  "turns-archived",
  "archived",
] satisfies ImportPoint[])
  test(`restart after process death at import ${point}`, async () => {
    const { ns, options } = await fixture();
    const hashes = await sources(ns);
    await killed(ns, "import", point);
    const selected = await readListenerFormat(ns);
    if (
      [
        "selector",
        "ready",
        "ledger-archived",
        "turns-archived",
        "archived",
      ].includes(point)
    ) {
      expect(selected).toEqual({ format: "journal", generation: 1 });
      await legacy("fenced", ns);
      const state = await openListenerNamespace(options);
      try {
        expect(state && [...state.rows("inputs")]).toHaveLength(2);
      } finally {
        await state?.close();
      }
      for (const name of legacyStores)
        expect(await pathInfo(`${ns[name]}.imported-1`)).toBeDefined();
    } else {
      expect(selected.format).toBe("legacy");
      if (["terminals", "import", "snapshot", "installed"].includes(point))
        await legacy("fenced", ns);
      expect(
        await openListenerNamespace({ ...options, enabled: false }),
      ).toBeUndefined();
      expect(await sources(ns)).toEqual(hashes);
      for (const name of legacyStores)
        expect(await pathInfo(`${ns[name]}.importing-1`)).toBeUndefined();
      expect(await pathInfo(ns.journal)).toBeUndefined();
    }
  }, 35000);

test("cutover includes the final write from a legacy record lock holder", async () => {
  const { ns, options } = await fixture();
  const path = join(ns.turns, "agent-test_conv-record.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  const release = await acquireDurableFileLock(path);
  const ledgerFenced = Promise.withResolvers<void>();
  const opened = openListenerNamespace({
    ...options,
    step(point) {
      if (point === "ledger") ledgerFenced.resolve();
    },
  });
  try {
    await Promise.race([ledgerFenced.promise, opened]);
    record.revision = "last-legacy-write";
    await writeDurableJson(path, record);
  } finally {
    await release();
  }
  const state = await opened;
  if (!state) throw new Error("Missing journal");
  try {
    expect(
      journalTurns(state)
        .turns.reader("agent-test", "conv-record")
        .mainOrThrow()?.revision,
    ).toBe(record.revision);
  } finally {
    await state.close();
  }
});

test("a recreated legacy directory preserves both writers' evidence and blocks activation", async () => {
  const { ns, options } = await fixture();
  await expect(
    openListenerNamespace({
      ...options,
      async step(point) {
        if (point !== "turns-moved") return;
        await mkdir(ns.turns);
        await writeFile(join(ns.turns, "new-writer"), "new");
      },
    }),
  ).rejects.toThrow("both copies were preserved");
  expect((await readListenerFormat(ns)).format).toBe("legacy");
  expect(await readFile(join(ns.turns, "new-writer"), "utf8")).toBe("new");
  expect(
    await pathInfo(
      join(`${ns.turns}.importing-1`, "agent-test_conv-record.json"),
    ),
  ).toBeDefined();
  expect(JSON.parse(await readFile(ns.ledger, "utf8")).version).toBe(99);
});

test("an invalid source restores the original bytes and leaves the selector on legacy", async () => {
  const { ns, options } = await fixture();
  const [name] = await readdir(ns.terminals);
  if (!name) throw new Error("Missing source terminal");
  await writeDurableJson(join(ns.terminals, name), { terminals: [] });
  const before = await sources(ns);
  await expect(openListenerNamespace(options)).rejects.toThrow(
    "Invalid turn-finished record",
  );
  expect(await sources(ns)).toEqual(before);
  expect(await readListenerFormat(ns)).toEqual({
    format: "legacy",
    generation: 0,
  });
  expect(await pathInfo(ns.journal)).toBeUndefined();
  expect(await pathInfo(ns.transition)).toBeUndefined();
});

test("archive expiry removes only the imported copies and reactivation fences prior epochs", async () => {
  const { ns, options } = await fixture();
  const first = await openListenerNamespace(options);
  if (!first) throw new Error("Missing journal");
  const epoch = first.lease.owner.epoch;
  await first.close();
  const history = join(ns.directory, "listener-import-archives");
  const [entry] = JSON.parse(await readFile(history, "utf8"));
  expect(entry.generation).toBe(1);
  expect(entry.until).toBeGreaterThan(Date.now());
  await writeDurableJson(history, [{ generation: 1, until: 1 }]);
  await (await openListenerNamespace(options))?.close();
  for (const key of legacyStores) {
    expect(await pathInfo(`${ns[key]}.imported-1`)).toBeUndefined();
    expect((await pathInfo(ns[key]))?.isFile()).toBe(true);
  }
  await exportListenerState(options);
  const alias = join(ns.root, "ledger-directory-alias");
  await symlink(ns.directory, alias, "junction");
  const reactivated = await openListenerNamespace({
    ...options,
    explicit: true,
    source: join(alias, basename(ns.ledger)),
  });
  if (!reactivated) throw new Error("Missing reactivated journal");
  try {
    expect(await readListenerFormat(ns)).toEqual({
      format: "journal",
      generation: 3,
    });
    expect(reactivated.lease.owner.epoch).toBeGreaterThan(epoch);
    expect([...reactivated.rows("inputs")]).toHaveLength(2);
  } finally {
    await reactivated.close();
  }
});

test("two distinct ledger sources leave the legacy namespace intact", async () => {
  const { ns, options } = await fixture();
  const hashes = await sources(ns);
  const other = join(ns.root, "second-ledger.json");
  await cp(ns.ledger, other);
  await expect(
    openListenerNamespace({ ...options, source: other }),
  ).rejects.toThrow("Two legacy input ledger sources");
  expect((await readListenerFormat(ns)).format).toBe("legacy");
  expect(await sources(ns)).toEqual(hashes);
});

test("legacy writers preserve and complete inputs accepted on both sides of cutover", async () => {
  const { ns, options } = await fixture();
  const state = await openListenerNamespace(options);
  if (!state) throw new Error("Missing journal");
  try {
    await expect(
      exportListenerState({ ...options, leaseWaitMs: 20 }),
    ).rejects.toThrow("still running");
    const listener = createRuntime();
    const ledger = createAcceptedInputDispositionLedger({
      persistentPath: ns.ledger,
    });
    listener.acceptedInputDispositionLedger = ledger;
    await JournalInputLedger.attach(state, ledger);
    const agent = "agent-test",
      conv = "conv-legacy";
    const runtime = getOrCreateScopedRuntime(listener, agent, conv);
    expect(
      rememberInputDisposition(
        runtime,
        { domain: "input", id: "journal-input" },
        "queued",
        {
          incoming: {
            type: "message",
            agentId: agent,
            conversationId: conv,
            messages: [{ role: "user", content: "new" }],
          },
        },
      ),
    ).toBe(true);
    journalTurns(state).terminals.transact(agent, conv, (rows) =>
      putTerminal(
        rows,
        agent,
        conv,
        {
          type: "turn_finished",
          turn_id: "journal-terminal",
          stop_reason: "end_turn",
          terminal_consumer_ids: ["consumer"],
        },
        { canRotate: true, connectionId: null, lineageId: null },
      ),
    );
  } finally {
    await state.close();
  }
  expect(await exportListenerState(options)).toEqual({
    format: "legacy",
    generation: 2,
  });
  expect(await pathInfo(`${ns.journal}.retired-1`)).toBeDefined();
  await legacy("complete", ns);
  expect(await openListenerNamespace(options)).toBeUndefined();
}, 30000);

test("resuming an export preserves a newer legacy admission made after the ledger handoff", async () => {
  const { ns, options } = await fixture();
  await (await openListenerNamespace(options))?.close();
  await killed(ns, "export", "ledger");
  const listener = createRuntime();
  listener.acceptedInputDispositionLedger =
    createAcceptedInputDispositionLedger({ persistentPath: ns.ledger });
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-test",
    "conv-handoff",
  );
  expect(
    rememberInputDisposition(
      runtime,
      { domain: "input", id: "handoff-input" },
      "queued",
      {
        incoming: {
          type: "message",
          agentId: "agent-test",
          conversationId: "conv-handoff",
          messages: [{ role: "user", content: "after handoff" }],
        },
      },
    ),
  ).toBe(true);
  const accepted = await readFile(ns.ledger);
  expect((await readListenerFormat(ns)).format).toBe("journal");
  await exportListenerState(options);
  expect(await readFile(ns.ledger)).toEqual(accepted);
  expect((await readListenerFormat(ns)).format).toBe("legacy");
}, 30000);

test("a valid legacy file with a changed checksum cannot cross the export gate", async () => {
  const { ns, options } = await fixture();
  await (await openListenerNamespace(options))?.close();
  await killed(ns, "export", "verified");
  const path = `${ns.ledger}.exporting-1`;
  const verified = await readFile(path);
  const replacement = JSON.parse(verified.toString());
  replacement.nextGeneration++;
  await writeDurableJson(path, replacement);
  await expect(exportListenerState(options)).rejects.toThrow(
    "checksum mismatch",
  );
  expect((await readListenerFormat(ns)).format).toBe("journal");
  expect(JSON.parse(await readFile(ns.ledger, "utf8")).version).toBe(99);
  await writeFile(path, verified);
  expect((await exportListenerState(options)).format).toBe("legacy");
}, 30000);

for (const point of [
  "cut",
  "verified",
  "turns-unfenced",
  "turns",
  "terminals-unfenced",
  "terminals",
  "handoff",
  "ledger",
  "selector",
  "retired",
])
  test(`resumes export after process death at ${point}`, async () => {
    const { ns, options } = await fixture();
    const hashes = await sources(ns);
    await (await openListenerNamespace(options))?.close();
    await killed(ns, "export", point);
    expect(await exportListenerState(options)).toEqual({
      format: "legacy",
      generation: 2,
    });
    const exported = await sources(ns);
    expect(Object.keys(exported).sort()).toEqual(Object.keys(hashes).sort());
    const data = JSON.parse(await readFile(ns.ledger, "utf8"));
    expect(Object.keys(data.entries)).toHaveLength(2);
    expect(await pathInfo(ns.transition)).toBeUndefined();
  }, 30000);

test("imports canonical legacy names containing a lock suffix", async () => {
  const { ns, options } = await fixture();
  await legacy("lock-names", ns);
  const hashes = await sources(ns);
  const state = await openListenerNamespace(options);
  if (!state) throw new Error("Missing journal");
  try {
    const scope = journalTurnScope("agent-test", "conv.json.lock-backup"),
      turns = journalTurns(state);
    await turns.materialize(scope);
    expect(turns.mains(scope).records[0]?.results[0]).toMatchObject({
      tool_return: "x".repeat(80000),
    });
    const report = JSON.parse(
      await readFile(join(ns.journal, "import-report"), "utf8"),
    );
    expect(report.counts.turns).toBe(2);
    expect(report.sources).toEqual(hashes);
  } finally {
    await state.close();
  }
});
test("an older send without dispatch evidence remains recoverable in the journal", async () => {
  const { ns, options } = await fixture();
  const state = await openListenerNamespace(options);
  if (!state) throw new Error("Missing journal");
  const id = { domain: "input" as const, id: "pre-fence" };
  const agent = "agent-test",
    conv = "conv-ambiguous";
  try {
    const ledger = createAcceptedInputDispositionLedger({
      persistentPath: ns.ledger,
    });
    const listener = createRuntime();
    listener.acceptedInputDispositionLedger = ledger;
    await JournalInputLedger.attach(state, ledger);
    const runtime = getOrCreateScopedRuntime(listener, agent, conv);
    expect(
      rememberInputDisposition(runtime, id, "started", {
        incoming: {
          type: "message",
          agentId: agent,
          conversationId: conv,
          messages: [{ role: "user", content: "pending", otid: id.id }],
        },
      }),
    ).toBe(true);
    journalTurns(state).turns.transact(agent, conv, (rows) =>
      rows.putMain({
        agentId: agent,
        conversationId: conv,
        requestOtid: id.id,
        firstSendOtids: [id.id],
        durableInputIdentities: [id],
        runId: null,
        results: [],
        toolCallIds: [],
        workingDirectory: "/",
      }),
    );
  } finally {
    await state.close();
  }
  await expect(exportListenerState(options)).rejects.toThrow(
    "Recover the pending backend send",
  );
  expect(await pathInfo(ns.transition)).toBeUndefined();
  const reopened = await openListenerNamespace(options);
  if (!reopened) throw new Error("Missing journal after refused export");
  try {
    expect(
      journalTurns(reopened).turns.reader(agent, conv).main()?.requestOtid,
    ).toBe(id.id);
  } finally {
    await reopened.close();
  }
});
test("a legacy checkpoint survives an interrupted directory handoff", async () => {
  const { ns, options } = await fixture();
  await (await openListenerNamespace(options))?.close();
  await killed(ns, "export", "turns");
  await legacy("late-checkpoint", ns);
  expect((await exportListenerState(options)).format).toBe("legacy");
  expect(
    JSON.parse(
      await readFile(join(ns.turns, "agent-test_conv-record.json"), "utf8"),
    ).runId,
  ).toBe("later-checkpoint");
}, 90000);

test("terminal collisions during export preserve both writers' pending deliveries and ACKs", async () => {
  const { ns, options } = await fixture();
  const scope = ["agent-test", "conv-legacy"] as const;
  const files = createTurnFinishedStore(ns.terminals);
  const message = (id: string) => ({
    type: "turn_finished" as const,
    turn_id: id,
    stop_reason: "end_turn" as const,
    terminal_consumer_ids: ["one", "two"],
  });
  const old = files.put(...scope, message("old-pending"));
  files.claim(...scope, old.id, "first");
  expect(files.acknowledge(...scope, old.id, "first", "one")).toBe(true);
  await (await openListenerNamespace(options))?.close();
  let freshId: string | undefined;
  const exported = await exportListenerState({
    ...options,
    step(point) {
      if (point !== "terminals-unfenced") return;
      const fresh = files.put(...scope, message("new-pending"));
      freshId = fresh.id;
      files.claim(...scope, fresh.id, "second");
      expect(files.acknowledge(...scope, fresh.id, "second", "two")).toBe(true);
    },
  });
  expect(exported).toEqual({ format: "legacy", generation: 2 });
  const pending = files.readOrThrow(...scope)?.terminals;
  expect(pending?.find((row) => row.id === old.id)).toEqual(
    expect.objectContaining({ acknowledgedConsumerIds: ["one"] }),
  );
  expect(pending?.find((row) => row.id === freshId)).toEqual(
    expect.objectContaining({ acknowledgedConsumerIds: ["two"] }),
  );
  expect(files.acknowledge(...scope, old.id, "first", "two")).toBe(true);
});

test("an explicit journal open completes the interrupted export and reimports before returning", async () => {
  const { ns, options } = await fixture();
  await (await openListenerNamespace(options))?.close();
  await killed(ns, "export", "cut");
  const opened = await openListenerNamespace({ ...options, explicit: true });
  try {
    expect(await readListenerFormat(ns)).toEqual({
      format: "journal",
      generation: 3,
    });
    expect(opened?.rowCount("inputs")).toBe(2);
    expect(await pathInfo(ns.transition)).toBeUndefined();
  } finally {
    await opened?.close();
  }
}, 30000);

test("a retried terminal merge uses the live ACKs and preserves both files on an identity conflict", async () => {
  const { ns, options } = await fixture();
  const scope = ["agent-test", "conv-legacy"] as const;
  const files = createTurnFinishedStore(ns.terminals);
  const shared = files.put(...scope, {
    type: "turn_finished",
    turn_id: "shared",
    stop_reason: "end_turn",
    terminal_consumer_ids: ["one", "two", "three"],
  });
  files.claim(...scope, shared.id, "journal-owner");
  expect(files.acknowledge(...scope, shared.id, "journal-owner", "one")).toBe(
    true,
  );
  const [name] = await readdir(ns.terminals);
  if (!name) throw new Error("Missing terminal file");
  const target = join(await realpath(ns.terminals), name);
  await (await openListenerNamespace(options))?.close();
  const live = {
    agentId: scope[0],
    conversationId: scope[1],
    terminals: [shared],
  };
  await expect(
    exportListenerState({
      ...options,
      async step(point) {
        if (point !== "terminals-unfenced") return;
        await mkdir(ns.terminals);
        await writeDurableJson(target, {
          ...live,
          terminals: [{ ...shared, createdAt: shared.createdAt + 1 }],
        });
      },
    }),
  ).rejects.toThrow("Conflicting terminal records");
  expect((await readListenerFormat(ns)).format).toBe("journal");
  expect(
    await pathInfo(join(`${ns.terminals}.exporting-1`, name)),
  ).toBeDefined();

  await writeDurableJson(target, live);
  const later = files.put(...scope, {
    ...shared.message,
    turn_id: "later",
    terminal_consumer_ids: ["two"],
  });
  const move = formatFiles.moveEntry;
  const fault = spyOn(formatFiles, "moveEntry").mockImplementation(
    async (from, to) => {
      if (to === target)
        throw new Error("Interrupted before merge publication");
      return move(from, to);
    },
  );
  try {
    await expect(exportListenerState(options)).rejects.toThrow(
      "Interrupted before merge publication",
    );
  } finally {
    fault.mockRestore();
  }
  files.claim(...scope, later.id, "live-owner");
  expect(files.acknowledge(...scope, later.id, "live-owner", "two")).toBe(true);
  files.claim(...scope, shared.id, "live-owner");
  expect(files.acknowledge(...scope, shared.id, "live-owner", "two")).toBe(
    true,
  );
  expect((await exportListenerState(options)).generation).toBe(2);
  const merged = files.readOrThrow(...scope)?.terminals;
  expect(merged?.find((row) => row.id === later.id)).toBeUndefined();
  expect(
    merged?.find((row) => row.id === shared.id)?.acknowledgedConsumerIds.sort(),
  ).toEqual(["one", "two"]);
  expect(files.acknowledge(...scope, shared.id, "live-owner", "three")).toBe(
    true,
  );
});

for (const withSibling of [false, true])
  test(
    withSibling
      ? "export retry preserves a staged-only sibling after the last live terminal is acknowledged and deleted"
      : "export retry leaves the terminal file deleted when every staged terminal retired live",
    async () => {
      const { ns, options } = await fixture();
      const scope = ["agent-test", "conv-legacy"] as const;
      const files = createTurnFinishedStore(ns.terminals);
      const sibling = files.readOrThrow(...scope)?.terminals[0];
      if (!sibling) throw new Error("Missing staged terminal");
      if (!withSibling) files.remove(...scope, sibling.id);
      const shared = files.put(...scope, {
        type: "turn_finished",
        turn_id: "shared",
        stop_reason: "end_turn",
        terminal_consumer_ids: ["consumer"],
      });
      const [name] = await readdir(ns.terminals);
      if (!name) throw new Error("Missing terminal file");
      const target = join(await realpath(ns.terminals), name);
      await (await openListenerNamespace(options))?.close();
      const move = formatFiles.moveEntry;
      const fault = spyOn(formatFiles, "moveEntry").mockImplementation(
        async (from, to) => {
          if (to === target)
            throw new Error("Interrupted before merge publication");
          return move(from, to);
        },
      );
      try {
        await expect(
          exportListenerState({
            ...options,
            async step(point) {
              if (point !== "terminals-unfenced") return;
              await mkdir(ns.terminals);
              await writeDurableJson(target, {
                agentId: scope[0],
                conversationId: scope[1],
                terminals: [shared],
              });
            },
          }),
        ).rejects.toThrow("Interrupted before merge publication");
      } finally {
        fault.mockRestore();
      }
      files.claim(...scope, shared.id, "live");
      expect(files.acknowledge(...scope, shared.id, "live", "consumer")).toBe(
        true,
      );
      expect(await pathInfo(target)).toBeUndefined();
      await exportListenerState(options);
      if (withSibling)
        expect(files.readOrThrow(...scope)?.terminals).toEqual([sibling]);
      else expect(await pathInfo(target)).toBeUndefined();
    },
  );
