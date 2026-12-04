import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDurableFileLock } from "./durable-file-lock";
import {
  createTurnFinishedStore,
  encodeTurnFinishedScope,
  type PersistedTurnFinishedRecord,
  TURN_FINISHED_REPLAY_TTL_MS,
} from "./turn-finished-replay";

test("clean snapshots remain readable while a writer holds the lock", () => {
  const directory = mkdtempSync(join(tmpdir(), "turn-finished-"));
  const path = join(directory, `${encodeTurnFinishedScope(null, "conv")}.json`);
  try {
    const store = createTurnFinishedStore(directory, { lockAttempts: 2 });
    const message = {
      type: "turn_finished",
      turn_id: "first",
      stop_reason: "end_turn",
    } as const;
    const absentLock = acquireDurableFileLock(path);
    try {
      expect(store.readOrThrow(null, "conv")).toBeNull();
    } finally {
      absentLock();
    }

    store.put(null, "conv", message);
    const latest = store.put(null, "conv", { ...message, turn_id: "latest" });
    const release = acquireDurableFileLock(path);
    try {
      expect(store.read(null, "conv")?.terminals).toHaveLength(2);
      const record: PersistedTurnFinishedRecord = JSON.parse(
        readFileSync(path, "utf8"),
      );
      if (!record.terminals[0]) throw new Error("Missing first terminal");
      record.terminals[0].createdAt = Date.now() - TURN_FINISHED_REPLAY_TTL_MS;
      writeFileSync(path, JSON.stringify(record));
      expect(() => store.readOrThrow(null, "conv")).toThrow(
        "Timed out acquiring durable filesystem lock",
      );
      expect(JSON.parse(readFileSync(path, "utf8")).terminals).toHaveLength(2);
    } finally {
      release();
    }
    expect(store.readOrThrow(null, "conv")?.terminals).toEqual([latest]);
    expect(JSON.parse(readFileSync(path, "utf8")).terminals).toEqual([latest]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("opening a terminal store leaves unrelated conversation locks untouched", () => {
  const directory = mkdtempSync(join(tmpdir(), "turn-finished-"));
  try {
    const store = createTurnFinishedStore(directory);
    for (let index = 0; index < 64; index += 1) {
      store.put("agent", `conversation-${index}`, {
        type: "turn_finished",
        turn_id: `turn-${index}`,
        stop_reason: "end_turn",
      });
    }
    const lockPath = join(
      directory,
      `${encodeTurnFinishedScope("agent", "conversation-63")}.json.lock`,
    );
    mkdirSync(lockPath);
    const deadOwner = join(lockPath, "2147483647-dead.json");
    writeFileSync(
      deadOwner,
      JSON.stringify({
        token: "dead",
        pid: 2_147_483_647,
        processStart: "dead",
      }),
    );

    const reopened = createTurnFinishedStore(directory);
    expect(reopened.read("agent", "conversation-0")?.terminals).toHaveLength(1);
    expect(existsSync(deadOwner)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scope tuple encoding cannot collide through separators or null", () => {
  const scopes = [
    encodeTurnFinishedScope(null, "agent-a_conversation-b"),
    encodeTurnFinishedScope("a", "conversation-b"),
    encodeTurnFinishedScope("a_b", "conversation-b"),
    encodeTurnFinishedScope("null", "agent-a_conversation-b"),
  ];
  expect(new Set(scopes).size).toBe(scopes.length);
});
