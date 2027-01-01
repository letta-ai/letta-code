import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { SDKToolUseMessage } from "@cursor/sdk";
import { createCursorProgress, createCursorTools } from "./cursor-progress";
import {
  closeCursorSessions,
  hasActiveCursorTurn,
  listCursorModels,
  runCursorTurn,
  sendCursorMessage,
} from "./cursor-session";
import {
  formatExternalCodingAgentId,
  parseExternalCodingAgentId,
} from "./external-coding-agent";
import type { ExternalToolResult } from "./external-tool-call";

import { persistNativeSessionOwner } from "./native-session-owner";

const options = {
  parentAgentId: "agent-cursor-test",
  cwd: tmpdir(),
  prompt: "Do not run",
};

test("Cursor sessions round-trip through local and computer-qualified handles", () => {
  const id = randomUUID();
  for (const computer of [undefined, "office-mac"]) {
    const handle = formatExternalCodingAgentId("cursor", id, computer);
    expect(parseExternalCodingAgentId(handle)).toEqual({
      type: "cursor",
      sessionId: id,
      ...(computer ? { computer } : {}),
    });
  }
  expect(parseExternalCodingAgentId("cursor_../../other-session")).toBeNull();
  expect(parseExternalCodingAgentId(`cursor_${id}@`)).toBeNull();
});

test("Cursor fails before spawning when credentials or a first-turn model are absent", async () => {
  const missingKey = await runCursorTurn(
    { ...options, model: "composer-2.5" },
    {},
  );
  expect(missingKey.success).toBe(false);
  expect(missingKey.error).toContain("CURSOR_API_KEY");
  const missingModel = await runCursorTurn(options, {
    CURSOR_API_KEY: "test-not-a-key",
  });
  expect(missingModel.success).toBe(false);
  expect(missingModel.error).toContain("explicit model");
  expect(missingModel.error).not.toContain("test-not-a-key");
});

test("Cursor rejects cancelled work and unsafe persisted-session paths", async () => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = await runCursorTurn(
    { ...options, signal: controller.signal },
    {},
  );
  expect(cancelled.success).toBe(false);
  expect(cancelled.error).toMatch(/aborted/i);
  const invalid = await runCursorTurn(
    { ...options, resumeSessionId: "../escape" },
    {},
  );
  expect(invalid.success).toBe(false);
  expect(invalid.error).toContain("Invalid Cursor session");
  await expect(
    sendCursorMessage({ ...options, sessionId: "../escape" }, {}),
  ).rejects.toThrow("Invalid Cursor session");
});

async function withCursorApi<T>(
  respond: (path: string) => Response,
  body: (env: NodeJS.ProcessEnv, paths: string[]) => Promise<T>,
): Promise<T> {
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return respond(path);
    },
  });
  try {
    return await body(
      {
        ...process.env,
        CURSOR_API_KEY: "test-not-a-key",
        CURSOR_BACKEND_URL: `http://127.0.0.1:${server.port}`,
      },
      paths,
    );
  } finally {
    server.stop(true);
  }
}

test("Cursor model discovery fails closed on missing keys, API errors, and bad catalogs", async () => {
  await expect(listCursorModels(tmpdir(), {})).rejects.toThrow(
    "CURSOR_API_KEY",
  );
  await withCursorApi(
    () => Response.json({ error: "Invalid User API Key" }, { status: 401 }),
    async (env) => {
      await expect(listCursorModels(tmpdir(), env)).rejects.toThrow();
    },
  );
  await withCursorApi(
    () => Response.json({}),
    async (env) => {
      await expect(listCursorModels(tmpdir(), env)).rejects.toThrow(
        "Cursor did not return a model catalog",
      );
    },
  );
}, 60_000);

test("Cursor rejects direct resume and messaging by another agent", async () => {
  const sessionId = randomUUID();
  persistNativeSessionOwner("cursor", sessionId, {
    agentId: "agent-owner",
    conversationId: "conv-owner",
  });
  const env = { CURSOR_API_KEY: "test-not-a-key" };
  const error = "Cursor session does not belong to this agent";
  expect(
    await runCursorTurn({ ...options, resumeSessionId: sessionId }, env),
  ).toMatchObject({ success: false, error });
  await expect(
    sendCursorMessage({ ...options, sessionId }, env),
  ).rejects.toThrow(error);
});

test("Cursor reserves a resumed session before setup and releases it on cancellation", async () => {
  const sessionId = randomUUID();
  persistNativeSessionOwner("cursor", sessionId, {
    agentId: options.parentAgentId,
    conversationId: "conv-owner",
    cwd: options.cwd,
  });
  const controller = new AbortController();
  const turn = runCursorTurn(
    { ...options, signal: controller.signal, resumeSessionId: sessionId },
    { CURSOR_API_KEY: "test-not-a-key" },
  );
  try {
    expect(hasActiveCursorTurn(options.parentAgentId, sessionId)).toBe(true);
    const competing = await runCursorTurn(
      { ...options, resumeSessionId: sessionId },
      { CURSOR_API_KEY: "test-not-a-key" },
    );
    expect(competing.error).toContain("already has an active turn");
  } finally {
    controller.abort();
    await turn;
  }
  expect(hasActiveCursorTurn(options.parentAgentId, sessionId)).toBe(false);
});

test("Cursor pairs overlapping results once and scrubs output before truncation", () => {
  const starts: string[] = [];
  const results: ExternalToolResult[] = [];
  const text: string[] = [];
  const secret = "test-private-marker";
  const progress = createCursorProgress(
    {
      onToolCall: (call) => starts.push(call.id),
      onToolResult: (result) => results.push(result),
      onText: (delta) => text.push(delta),
    },
    { TOKEN: secret },
  );
  const tool = createCursorTools(progress.update);
  const shell: SDKToolUseMessage = {
    type: "tool_call",
    agent_id: "agent",
    run_id: "run",
    call_id: "a",
    name: "shell",
    status: "running",
  };
  const mcp = { ...shell, call_id: "b", name: "mcp" };
  tool(shell);
  tool(mcp);
  progress.update({ type: "text", text: "prefix test-private-" });
  tool({
    ...mcp,
    status: "completed",
    result: {
      status: "success",
      value: { isError: true, content: [{ text: "denied" }] },
    },
  });
  progress.update({ type: "text", text: "marker suffix" });
  tool({
    ...shell,
    status: "completed",
    result: {
      status: "success",
      value: { exitCode: 7, stdout: secret + "a".repeat(9000), stderr: "" },
    },
  });
  tool({ ...shell, status: "completed" });
  progress.flush();
  expect(starts).toEqual(["a", "b"]);
  expect(results).toEqual([
    { id: "b", name: "mcp", isError: true, output: "denied" },
    {
      id: "a",
      name: "shell",
      isError: true,
      output: expect.stringContaining("Exit code: 7"),
    },
  ]);
  expect(results[1]?.output.length).toBeLessThanOrEqual(8192);
  expect(results[1]?.output).not.toContain(secret);
  expect(text.join("")).toBe("prefix TOKEN=<REDACTED> suffix");
});

test("closing Cursor sessions cancels a message waiting for the session lock", async () => {
  const sessionId = randomUUID();
  persistNativeSessionOwner("cursor", sessionId, {
    agentId: options.parentAgentId,
    conversationId: "conv-owner",
  });
  const message = sendCursorMessage({ ...options, sessionId }, {});
  const closing = closeCursorSessions();
  await expect(message).rejects.toThrow(/abort/i);
  await closing;
  expect(hasActiveCursorTurn(options.parentAgentId, sessionId)).toBe(false);
});
