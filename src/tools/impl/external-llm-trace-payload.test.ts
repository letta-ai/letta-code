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
