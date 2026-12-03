import { expect, test } from "bun:test";
import { buildClaudeStreamArgs } from "./claude-stream-args";

test("passes caller-scoped relay configuration on resume", () => {
  const mcpServers = { cloud: { command: "letta", args: ["cloud-tools"] } };
  const args = buildClaudeStreamArgs({
    resumeSessionId: "session-id",
    mcpServers,
  });
  expect(args).toContain("--mcp-config");
  expect(JSON.parse(args[args.indexOf("--mcp-config") + 1] ?? "")).toEqual({
    mcpServers,
  });
  expect(args).toContain("--resume");
});
