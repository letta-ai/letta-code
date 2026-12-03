import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableScopes } from "./durable-scopes.js";

const scope = { agent_id: "agent-one", conversation_id: "conv-first" };
const second = { ...scope, conversation_id: "conv-second" };
const registered = "conn-benchmark";

function status(runtime, connectionId) {
  return {
    type: "update_device_status",
    runtime,
    device_status: { current_connection_id: connectionId },
  };
}

test("requires every scope's agent and registered connection on each listener generation", () => {
  expect(() => new DurableScopes([{ ...scope, agent_id: "" }])).toThrow(
    "Invalid benchmark scope",
  );
  const scopes = new DurableScopes([scope, second]);
  for (const connection of [null, "conn-", "local", "conn-other"]) {
    expect(() =>
      scopes.observe(status(scope, connection), 1, registered),
    ).toThrow("Invalid listener connection");
  }
  expect(() => scopes.observe(status(scope, "local"), 1, "local")).toThrow(
    "Invalid listener connection",
  );
  for (const agent_id of [undefined, "", "agent-other"]) {
    expect(() =>
      scopes.observe(status({ ...scope, agent_id }, registered), 1, registered),
    ).toThrow("Unexpected listener agent");
  }
  scopes.observe(status(scope, registered), 1, registered);
  expect(scopes.connected(1)).toBe(false);
  scopes.observe(status(second, registered), 1, registered);
  expect(scopes.connected(1)).toBe(true);
  scopes.observe(status(second, registered), 2, registered);
  expect(scopes.connected(2)).toBe(false);
  scopes.observe(status(scope, registered), 2, registered);
  expect(scopes.connected(2)).toBe(true);
});

test("joins listener evidence to each physical turn's namespace, scope, run and durable input key", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-turn-record-"));
  const scopes = new DurableScopes([scope]);
  const baseUrl = "http://127.0.0.1:8080";
  const namespace = createHash("sha256")
    .update(baseUrl)
    .digest("hex")
    .slice(0, 24);
  const dir = join(root, "config", "listener-state", namespace);
  const file = "agent-one_conv-first.json";
  const key = "input-37-0-0";
  const keys = new Map([[scope.conversation_id, key]]);
  const record = {
    agentId: scope.agent_id,
    conversationId: scope.conversation_id,
    runId: `run-${key}`,
    durableInputIdentities: [{ domain: "input", id: key }],
  };
  try {
    await mkdir(dir, { recursive: true });
    const write = (changes) =>
      writeFile(join(dir, file), JSON.stringify({ ...record, ...changes }));
    const read = () => scopes.readTurnRecords(root, baseUrl, keys, 1);
    await write({});
    expect(await read()).toEqual([]);
    scopes.observe(status(scope, registered), 1, registered);
    expect(await read()).toEqual([
      {
        agentId: scope.agent_id,
        conversationId: scope.conversation_id,
        connectionId: registered,
        generation: 1,
        runId: record.runId,
        key,
        file,
      },
    ]);
    expect(await scopes.readTurnRecords(root, baseUrl, keys, 2)).toEqual([]);
    expect(
      await scopes.readTurnRecords(root, "http://127.0.0.1:8081", keys, 1),
    ).toEqual([]);
    for (const changes of [
      { agentId: "agent-other" },
      { conversationId: second.conversation_id },
      { runId: "run-previous" },
      { durableInputIdentities: [] },
      { durableInputIdentities: [{ domain: "input", id: "previous" }] },
      { durableInputIdentities: [{ domain: "teleport", id: key }] },
    ]) {
      await write(changes);
      expect(await read()).toEqual([]);
    }
    await rm(join(dir, file));
    expect(await read()).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
