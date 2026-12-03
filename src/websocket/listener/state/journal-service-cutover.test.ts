import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  authorityPersistentPathForServer,
  readAuthorityRecords,
} from "@/agent/mcp-originator-authority-file";
import { readCronFile } from "@/cron/cron-store";
import { readCronRunLogEntries, resolveCronRunLogPath } from "@/cron/run-log";
import { InputJournalCodec } from "@/websocket/listener/state/input-journal-codec";
import { journalCronLog } from "@/websocket/listener/state/journal-cron";
import { readFrame } from "@/websocket/listener/state/journal-frame";
import { createOriginatorIntentLog } from "@/websocket/listener/state/journal-service-logs";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import type { StateOp } from "@/websocket/listener/state/journal-values";
import { exportListenerState } from "@/websocket/listener/state/legacy-export";
import { openListenerNamespace } from "@/websocket/listener/state/legacy-import";
import {
  listenerNamespace,
  readTransition,
} from "@/websocket/listener/state/listener-format";

const run = promisify(execFile);
const serverUrl = "http://localhost:1";
let root: string;
async function setup() {
  root = await mkdtemp(join(tmpdir(), "service-cutover-"));
  return listenerNamespace(root, serverUrl);
}
afterEach(async () => {
  if (root) await rm(root, { force: true, recursive: true });
});
async function child(action: string) {
  const result = await run(
    process.execPath,
    ["scripts/integration/listener-service-state-fixture.ts", action],
    {
      env: {
        ...process.env,
        NODE_ENV: "production",
        LETTA_BASE_URL: serverUrl,
        LETTA_CONFIG_DIR: root,
        LETTA_HOME: root,
        LETTA_LISTENER_STATE_JOURNAL: "1",
      },
      timeout: 60_000,
    },
  ).then(
    () => undefined,
    (
      error: Error & { signal?: string | null; code?: number; stdout?: string },
    ) => error,
  );
  if (action.endsWith("-restart")) {
    if (result) throw result;
  } else {
    expect(result?.stdout?.trim().split(/\r?\n/)).toContain(
      `listener cut ${action}`,
    );
    expect(
      (typeof result?.code === "number" && result.code !== 0) ||
        !!result?.signal,
    ).toBe(true);
  }
}
async function transactions(dir: string) {
  const file = await open(join(dir, "segment-0"), "r");
  const result: StateOp[][] = [];
  try {
    let offset = 0;
    for (;;) {
      const frame = await readFrame(file, offset);
      if (!frame) break;
      if (frame === "incomplete")
        throw new Error("Incomplete committed segment");
      if (offset) result.push(...JSON.parse(frame.body.toString()));
      offset = frame.end;
    }
  } finally {
    await file.close();
  }
  return result;
}

for (const action of ["terminal", "input-terminal"])
  test(`${action} and retirement share a transaction and restart publishes it before journal initialization returns`, async () => {
    const ns = await setup();
    await child(action);
    const before = await readAuthorityRecords(
      authorityPersistentPathForServer(serverUrl, root),
    );
    expect(before.get("origin")?.state).toBe("live");
    const batches = await transactions(ns.journal);
    expect(
      batches.some((ops) =>
        ["terminals", "originator_intents"].every((t) =>
          ops.some((op) => op.table === t && op.value),
        ),
      ),
    ).toBe(true);
    if (action === "input-terminal") {
      expect(
        batches.some(
          (ops) =>
            ops.some((op) => op.table === "originator_intents") &&
            ops.some(
              (op) =>
                op.table === "inputs" &&
                typeof op.value === "string" &&
                JSON.parse(op.value).entry?.preparedTerminal?.message
                  ?.turn_id === "terminal",
            ),
        ),
      ).toBe(true);
    }
    await child("authority-restart");
    expect(
      (
        await readAuthorityRecords(
          authorityPersistentPathForServer(serverUrl, root),
        )
      ).get("origin"),
    ).toMatchObject({ state: "terminal", floor: 8 });
  }, 30000);

test("a committed origin swap fences both origins when the process dies after accepting the queued handoff", async () => {
  const ns = await setup();
  await child("origin-swap");
  const batch = (await transactions(ns.journal)).find(
    (ops) =>
      ops.some((op) => op.table === "turns") &&
      ops.some((op) => op.table === "originator_intents"),
  );
  expect(
    batch
      ?.filter((op) => op.table === "originator_intents")
      .map((op) => op.key)
      .sort(),
  ).toEqual(["next", "parked"]);
  await child("swap-restart");
  const persisted = await readAuthorityRecords(
    authorityPersistentPathForServer(serverUrl, root),
  );
  for (const id of ["parked", "next"])
    expect(persisted.get(id)).toMatchObject({ state: "headerless", floor: 4 });
}, 30000);

test("a recovered cron claim is projected once and moves into the replayable input and turn in one transaction", async () => {
  const ns = await setup();
  await child("claim");
  await child("start");
  const batches = await transactions(ns.journal);
  expect(
    batches.some((ops) =>
      ["turns", "inputs", "cron_occurrences"].every((t) =>
        ops.some((op) => op.table === t && op.value),
      ),
    ),
  ).toBe(true);
  const store = await openListenerNamespace({
    configRoot: root,
    serverUrl,
    enabled: true,
  });
  if (!store) throw new Error("Missing journal");
  try {
    const data = await new InputJournalCodec(store.values).decode(store);
    expect(Object.values(data.entries)).toHaveLength(1);
    expect(Object.values(data.entries)[0]).toMatchObject({
      disposition: "started",
      queuedInput: {
        incoming: {
          messages: [{ role: "user", content: "recover the prompt" }],
        },
      },
    });
  } finally {
    await store.close();
  }
  expect(
    (await readCronFile(join(root, "crons.json"))).tasks[0]?.fire_count,
  ).toBe(1);
}, 30000);

test("rollback publishes retirements and skips a projected but unstarted one-off exactly once", async () => {
  await setup();
  await child("claim");
  await child("project");
  const options = { configRoot: root, serverUrl, enabled: true };
  const store = await openListenerNamespace(options);
  if (!store) throw new Error("Missing journal");
  const authority = createOriginatorIntentLog(store).authority;
  authority.put("old", { floor: 2, retiringTo: "headerless", at: Date.now() });
  const first = authority.pending().get("old");
  if (!first) throw new Error("Missing initial retirement");
  authority.put("old", { floor: 4, retiringTo: "terminal", at: Date.now() });
  authority.remove("old", first);
  await store.close();
  await exportListenerState(options);
  await exportListenerState(options);
  const cronPath = join(root, "crons.json"),
    [task] = (await readCronFile(cronPath)).tasks;
  expect(task).toMatchObject({
    status: "active",
    fire_count: 0,
    last_run_outcome: "skipped",
  });
  if (!task) throw new Error("Missing task");
  const records = await readCronRunLogEntries(
    resolveCronRunLogPath({ storePath: cronPath, jobId: task.id }),
  );
  expect(records.filter((r) => r.status === "skipped")).toHaveLength(1);
  expect(
    JSON.parse(
      await readFile(authorityPersistentPathForServer(serverUrl, root), "utf8"),
    ).records.old,
  ).toMatchObject({ floor: 4, state: "terminal" });
}, 30000);

test("lost queue ownership leaves both MCP origins live across restart", async () => {
  await setup();
  await child("cancel-swap");
  await child("cancel-restart");
}, 90000);
test("recovery retires an observed origin in the same transaction as its terminal", async () => {
  const ns = await setup();
  await child("observed-origin");
  await child("recover-origin");
  expect(
    (await transactions(ns.journal)).some(
      (ops) =>
        ops.some(
          (op) => op.table === "originator_intents" && op.key === "origin",
        ) &&
        ops.some(
          (op) =>
            op.table === "inputs" &&
            typeof op.value === "string" &&
            JSON.parse(op.value).entry?.preparedTerminal,
        ),
    ),
  ).toBe(true);
  await child("authority-restart");
}, 90000);
test("unrepresentable turn names preserve a projected claim and allow journal startup", async () => {
  const ns = await setup();
  await child("claim");
  await child("project");
  const options = { configRoot: root, serverUrl, enabled: true };
  const state = await openListenerNamespace(options);
  if (!state) throw new Error("Missing journal");
  for (const [agentId, conversationId] of [
    ["a_b", "c"],
    ["a", "b_c"],
  ] as const) {
    journalTurns(state).turns.transact(agentId, conversationId, (rows) =>
      rows.putMain({
        agentId,
        conversationId,
        requestOtid: "request",
        runId: null,
        results: [],
        toolCallIds: [],
        workingDirectory: "/",
      }),
    );
  }
  await state.close();
  const cron = join(root, "crons.json"),
    before = await readFile(cron, "utf8");
  await expect(exportListenerState(options)).rejects.toThrow(
    "Conflicting legacy export filenames",
  );
  expect(await readTransition(ns)).toBeUndefined();
  const resumed = await openListenerNamespace(options);
  if (!resumed) throw new Error("Journal lost authority");
  try {
    expect((await journalCronLog(resumed).claimed()).length).toBe(1);
    expect(await readFile(cron, "utf8")).toBe(before);
  } finally {
    await resumed.close();
  }
}, 90000);
