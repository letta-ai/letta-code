import { expect, test } from "bun:test";
import { createBackend } from "./backend.js";
import { CrashOracle } from "./oracle.js";
import { startRelay } from "./relay.js";

test("records a bad local search result while unrelated turns can finish", async () => {
  const scopes = Array.from({ length: 5 }, (_, i) => ({
    agent_id: "agent-fixture",
    conversation_id: `conv-${i}`,
  }));
  const oracle = new CrashOracle();
  const backend = createBackend({ scopes, oracle, serviceMs: 0, onTool() {} });
  const relay = await startRelay({ seed: 1, backend: backend.handle });
  try {
    async function send(scope, messages) {
      const url = `${relay.baseUrl}/v1/conversations/${scope.conversation_id}/messages`;
      const response = await fetch(url, {
        method: "POST",
        body: JSON.stringify({ messages }),
      });
      expect(response.status).toBe(200);
      return response.text();
    }
    await Promise.all(
      [scopes[0], scopes[4]].map(async (scope) => {
        const key = `prime-${scope.conversation_id}`;
        oracle.offer(key, scope, "ui");
        await send(scope, [{ role: "user", otid: key }]);
        const approvals = [
          { tool_call_id: `call-${key}`, status: "success", tool_return: key },
        ];
        if (scope === scopes[4]) {
          approvals.push({
            tool_call_id: `search-${key}`,
            status: "success",
            tool_return: "No files found",
          });
        }
        const stream = await send(scope, [{ type: "approval", approvals }]);
        expect(stream).toContain('"stop_reason":"end_turn"');
      }),
    );
    expect(oracle.errors).toHaveLength(1);
    expect(oracle.errors[0]).toContain("No files found");
    expect(relay.errors).toEqual([]);
  } finally {
    await relay.close();
  }
});
