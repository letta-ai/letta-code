import { expect, test } from "bun:test";
import { RegisteredScopes } from "./registered-scopes.js";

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
  expect(() => new RegisteredScopes([{ ...scope, agent_id: "" }])).toThrow(
    "Invalid benchmark scope",
  );
  const scopes = new RegisteredScopes([scope, second]);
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
