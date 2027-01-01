import { expect, test } from "bun:test";
import {
  assembleTraceResponse,
  sanitizeTraceJson,
  traceCaptureEnabled,
} from "./external-llm-trace-payload";

test("strips credentials case-insensitively, including nested headers and known secret values", () => {
  const raw = JSON.stringify({
    headers: {
      Authorization: "Bearer secret",
      "X-API-Key": "secret",
      Cookie: "secret",
      "Set-Cookie": "secret",
      accept: "ok",
    },
    messages: [{ content: "value secret" }],
  });
  const clean = sanitizeTraceJson(raw, ["secret"]);
  expect(clean).not.toContain("secret");
  expect(JSON.parse(clean).headers.accept).toBe("ok");
  expect(JSON.parse(clean).headers.Authorization).toBe("[REDACTED]");
});

test("cloud credentials and telemetry consent are both required", () => {
  expect(traceCaptureEnabled({}, "https://api.letta.com", "key")).toBe(true);
  for (const env of [
    { DO_NOT_TRACK: "1" },
    { LETTA_CODE_TELEM: "0" },
    { LETTA_CODE_TELEM: "false" },
  ])
    expect(traceCaptureEnabled(env, "https://api.letta.com", "key")).toBe(
      false,
    );
  expect(traceCaptureEnabled({}, "http://localhost:8283", "key")).toBe(false);
  expect(traceCaptureEnabled({}, "http://api.letta.com", "key")).toBe(false);
  expect(traceCaptureEnabled({}, "https://api.letta.com", "")).toBe(false);
});

test("malformed provider events cannot break the forwarding path", () => {
  expect(
    assembleTraceResponse(
      'data: {"type":"message_start","message":null}\n\ndata: {"type":"message_delta","delta":{}}\n\n',
      true,
    ).complete,
  ).toBe(false);
});

test("redacts camel-case credential fields", () => {
  const clean = sanitizeTraceJson(
    JSON.stringify({
      accessToken: "credential",
      refreshToken: "credential",
      client_secret: "credential",
    }),
    [],
  );
  expect(clean).not.toContain("credential");
});

test("malformed block indexes cannot create huge sparse capture arrays", () => {
  const result = assembleTraceResponse(
    'data: {"type":"content_block_start","index":4294967294,"content_block":{"type":"text","text":"x"}}\n\n',
    true,
  );
  expect(result.complete).toBe(false);
  expect(result.response.content?.length ?? 0).toBeLessThan(10);
});

test("assembles Gemini text chunks without crossing thought, tool, or signature boundaries", () => {
  const toolCall = { functionCall: { name: "lookup", args: {} } };
  const signedThought = {
    text: "Signed thought.",
    thought: true,
    thoughtSignature: "signature",
  };
  const parts = [
    { text: "Use" },
    { text: " " },
    { text: "`letta" },
    { text: "-code`", thought: false },
    { text: "Think", thought: true },
    { text: " first.", thought: true },
    signedThought,
    { text: "Before tool." },
    toolCall,
    { text: "After tool." },
  ];
  const events = parts.map((part, index) => ({
    candidates: [
      {
        content: { role: "model", parts: [part] },
        ...(index === parts.length - 1 ? { finishReason: "STOP" } : {}),
      },
    ],
  }));
  const stream = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("");
  const result = assembleTraceResponse(stream, true, true);
  expect(result.complete).toBe(true);
  expect(result.response.candidates[0].content.parts).toEqual([
    { text: "Use `letta-code`" },
    { text: "Think first.", thought: true },
    signedThought,
    { text: "Before tool." },
    toolCall,
    { text: "After tool." },
  ]);
});
