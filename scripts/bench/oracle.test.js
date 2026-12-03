import { expect, test } from "bun:test";
import { CrashOracle } from "./oracle.js";

const scope = { agent_id: "agent-a", conversation_id: "conv-a" };
const neighbor = { ...scope, conversation_id: "conv-b" };
const key = "input-1";

function beforeCrash(policy = "exact", tool = true) {
  const oracle = new CrashOracle();
  for (const consumer of ["a", "b"]) {
    oracle.offer(key, scope, consumer, policy);
    oracle.observe("accept", key, scope, { consumer });
  }
  oracle.observe("backend", key, scope);
  if (tool) oracle.observe("effect", key, scope, { call: `call-${key}` });
  oracle.observe("terminal", key, scope, {
    terminal: "t",
    consumers: ["a", "b"],
    generation: 1,
  });
  oracle.observe("ack", key, scope, { terminal: "t", consumer: "a" });
  return oracle;
}

test("compares stable terminal identity, consumers and actual effect attempts across generations", () => {
  const oracle = beforeCrash();
  expect(oracle.verify()).toHaveLength(1);
  oracle.observe("terminal", key, scope, {
    terminal: "t",
    consumers: ["b", "a"],
    generation: 2,
  });
  oracle.observe("ack", key, scope, { terminal: "t", consumer: "b" });
  expect(oracle.verify()).toEqual([]);
  oracle.observe("effect", key, scope, { call: `call-${key}` });
  oracle.observe("terminal", key, scope, {
    terminal: "changed",
    consumers: ["a", "x"],
    generation: 2,
  });
  oracle.observe("accept", key, neighbor, { consumer: "a" });
  expect(oracle.verify()).toHaveLength(4);
});

test("permits an unresolved at-most-once effect and scopes identical input IDs independently", () => {
  const oracle = beforeCrash("at-most-once", false);
  oracle.observe("ack", key, scope, { terminal: "t", consumer: "b" });
  expect(oracle.verify()).toEqual([]);
  oracle.offer(key, neighbor, "c");
  expect(oracle.inputs.size).toBe(2);
  expect(oracle.verify()).toHaveLength(2);
  const exact = beforeCrash("exact", false);
  exact.observe("ack", key, scope, { terminal: "t", consumer: "b" });
  expect(exact.verify()).toHaveLength(1);
});

test("one terminal ACK satisfies a shared consumer across coalesced inputs", () => {
  const oracle = new CrashOracle();
  for (const input of ["first", "second"]) {
    oracle.offer(input, scope, "shared");
    oracle.observe("accept", input, scope, { consumer: "shared" });
    oracle.observe("backend", input, scope, { runKey: "first" });
    oracle.observe("effect", input, scope, { call: `call-${input}` });
  }
  oracle.offer("second", scope, "second-only");
  oracle.observe("accept", "second", scope, { consumer: "second-only" });
  const delivery = { terminal: "t", consumers: ["shared", "second-only"] };
  oracle.observe("terminal", "first", scope, { ...delivery, generation: 1 });
  oracle.observe("ack", "first", scope, { terminal: "t", consumer: "shared" });
  expect(oracle.verify()).toHaveLength(1);
  oracle.observe("terminal", "first", scope, { ...delivery, generation: 2 });
  oracle.observe("ack", "first", scope, {
    terminal: "t",
    consumer: "second-only",
  });
  expect(oracle.verify()).toEqual([]);
});
