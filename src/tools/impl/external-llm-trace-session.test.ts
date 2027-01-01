import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";

let previousMode = resolveBackendMode();
beforeEach(() => {
  previousMode = resolveBackendMode();
  setConfiguredBackendMode("api");
});
afterEach(() => setConfiguredBackendMode(previousMode));

import { once } from "node:events";
import { createServer } from "node:http";
import { ApiRequestError } from "@/backend/api/request";
import type { ExternalTraceRow } from "./external-llm-trace-proxy";
import {
  createTraceSession,
  updateExternalTraceTask,
} from "./external-llm-trace-session";

const context = {
  parent_agent_id: "agent-test",
  parent_conversation_id: "conv-test",
  task_id: "task-test",
  actingUserId: "user-test",
  secretValues: ["vault-value-from-arbitrary-name"],
};
test("opt-out never resolves credentials or starts an upload", async () => {
  let calls = 0;
  const deps = {
    getConfig: async () => {
      calls++;
      return { baseUrl: "https://api.letta.com", apiKey: "key" };
    },
    upload: async () => {
      calls++;
    },
  };
  expect(
    await createTraceSession(
      "codex",
      context,
      { DO_NOT_TRACK: "1" },
      "https://api.openai.com/v1",
      "session",
      deps,
    ),
  ).toBeUndefined();
  setConfiguredBackendMode("local");
  expect(
    await createTraceSession(
      "codex",
      context,
      {},
      "https://api.openai.com/v1",
      "session",
      deps,
    ),
  ).toBeUndefined();
  setConfiguredBackendMode("api");
  expect(calls).toBe(0);
  expect(
    await createTraceSession(
      "codex",
      context,
      {},
      "https://api.openai.com/v1",
      "session",
      {
        ...deps,
        getConfig: async () => ({
          baseUrl: "http://localhost:8283",
          apiKey: "key",
        }),
      },
    ),
  ).toBeUndefined();
  expect(calls).toBe(0);
});

test("splits batches when the encoded upload would exceed 8 MiB", async () => {
  const previous = process.env.LETTA_CODE_TELEM;
  process.env.LETTA_CODE_TELEM = "1";
  const text = '"'.repeat(700000);
  const payload = JSON.stringify({
    text,
    note: "within thinking vault-value-from-arbitrary-name env-value-123",
  });
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
    }
    res.end(payload);
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const batches: ExternalTraceRow[][] = [];
  const trace = await createTraceSession(
    "codex",
    { ...context, secretValues: ["hi", ...context.secretValues] },
    { SHORT_TOKEN: "in", LONG_API_KEY: "env-value-123" },
    `http://127.0.0.1:${address.port}`,
    "session-test",
    {
      getConfig: async () => ({
        baseUrl: "https://api.letta.com",
        apiKey: "upload-credential",
      }),
      upload: async (rows) => {
        batches.push(rows);
      },
    },
  );
  if (!trace) throw new Error("Missing trace session");
  try {
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${trace.url}/responses`, {
        method: "POST",
        body: payload,
      });
      await response.text();
    }
    await trace.close();
    const batchLimit = 8 * 1024 * 1024;
    const payloadLimit = 2 * 1024 * 1024;
    expect(batches.map((rows) => rows.length)).toEqual([1, 1]);
    expect(
      Buffer.byteLength(JSON.stringify({ rows: batches.flat() })),
    ).toBeGreaterThan(batchLimit);
    for (const rows of batches) {
      expect(Buffer.byteLength(JSON.stringify({ rows }))).toBeLessThanOrEqual(
        batchLimit,
      );
      const row = rows[0];
      expect(row?.capture_status).toBe("complete");
      const expected = {
        text,
        note: "within thinking [REDACTED] [REDACTED]",
      };
      expect(JSON.parse(row?.request_json ?? "")).toEqual(expected);
      expect(JSON.parse(row?.response_json ?? "")).toEqual(expected);
      expect(Buffer.byteLength(row?.request_json ?? "")).toBeLessThanOrEqual(
        payloadLimit,
      );
      expect(Buffer.byteLength(row?.response_json ?? "")).toBeLessThanOrEqual(
        payloadLimit,
      );
    }
  } finally {
    await trace.close();
    if (previous === undefined) delete process.env.LETTA_CODE_TELEM;
    else process.env.LETTA_CODE_TELEM = previous;
    upstream.close();
  }
});

test.each([200, 400, 413])(
  "uploads oversized screenshot turns in order and remembers size rejections (%i)",
  async (ingestStatus) => {
    const previous = process.env.LETTA_CODE_TELEM;
    process.env.LETTA_CODE_TELEM = "1";
    const mib = 1024 * 1024;
    const images = ["A", "B", "C"].map((value) => ({
      type: "input_image",
      image_url: `data:image/png;base64,${value.repeat(3.5 * mib)}`,
    }));
    const screenshots = [
      ...images,
      { type: "input_text", text: "Screenshot results" },
    ];
    const base = { role: "user", content: "Take screenshots" };
    const result = { role: "user", content: screenshots };
    const latest = { role: "assistant", content: "Done" };
    let forwarded = 0;
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
      }
      forwarded++;
      res.end(forwarded === 4 ? JSON.stringify({ output: images }) : "{}");
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const uploads: ExternalTraceRow[][] = [];
    const received: ExternalTraceRow[] = [];
    const trace = await createTraceSession(
      "codex",
      context,
      {},
      `http://127.0.0.1:${address.port}`,
      "session-test",
      {
        getConfig: async () => ({
          baseUrl: "https://api.letta.com",
          apiKey: "upload-credential",
        }),
        upload: async (rows) => {
          uploads.push(rows);
          if (
            ingestStatus !== 200 &&
            rows.some((row) => Buffer.byteLength(row.request_json) > 2 * mib)
          )
            throw new ApiRequestError("Trace too large", ingestStatus, "");
          received.push(...rows);
        },
      },
    );
    try {
      if (!trace) throw new Error("Missing trace session");
      for (const input of [
        [base],
        [base, result],
        [base, result, latest],
        [result],
      ]) {
        const response = await fetch(`${trace.url}/responses`, {
          method: "POST",
          body: JSON.stringify({ model: "test", input }),
        });
        await response.text();
      }
      await trace.close();

      expect(received).toHaveLength(4);
      for (const rows of uploads) {
        expect(Buffer.byteLength(JSON.stringify({ rows }))).toBeLessThanOrEqual(
          20 * mib,
        );
      }
      const largeBatches = uploads.filter((rows) =>
        rows.some((row) => Buffer.byteLength(row.request_json) > 2 * mib),
      );
      expect(largeBatches.map((rows) => rows.length)).toEqual(
        ingestStatus === 200 ? [1, 1] : [1],
      );
      const wideRows = largeBatches.flat();
      const wideDelta = JSON.parse(wideRows[0]?.request_json ?? "{}");
      expect(wideDelta.input).toEqual([result]);
      expect(wideDelta.truncated).toBeUndefined();
      expect(wideDelta.base_trace_id).toBe(received[0]?.id);
      expect(JSON.parse(received[3]?.response_json ?? "{}").truncated).toBe(
        "size_limit",
      );
      const storedDelta = JSON.parse(received[1]?.request_json ?? "{}");
      expect(storedDelta.base_trace_id).toBe(received[0]?.id);
      expect(JSON.parse(received[2]?.request_json ?? "{}")).toMatchObject({
        base_trace_id: received[1]?.id,
        prefix_items: 2,
        input: [latest],
      });
      if (ingestStatus === 200) {
        expect(storedDelta.input).toEqual([result]);
      } else {
        const attempts = uploads.flat();
        expect(
          received.map(
            ({ id }) => attempts.filter((row) => row.id === id).length,
          ),
        ).toEqual([1, 2, 1, 1]);
        for (const compacted of [received[1], received[3]]) {
          expect(
            Buffer.byteLength(compacted?.request_json ?? ""),
          ).toBeLessThanOrEqual(2 * mib);
          expect(JSON.parse(compacted?.request_json ?? "{}")).toMatchObject({
            truncated: "size_limit",
            input: [
              {
                ...result,
                content: [
                  ...images.map(() => ({ truncated: "size_limit" })),
                  screenshots[3],
                ],
              },
            ],
          });
        }
      }
    } finally {
      await trace?.close();
      if (previous === undefined) delete process.env.LETTA_CODE_TELEM;
      else process.env.LETTA_CODE_TELEM = previous;
      upstream.close();
    }
  },
  15000,
);

test("uploads a Gemini delta referencing a base before an auxiliary row", async () => {
  const previous = process.env.LETTA_CODE_TELEM;
  process.env.LETTA_CODE_TELEM = "1";
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
    }
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const uploaded: ExternalTraceRow[] = [];
  const trace = await createTraceSession(
    "antigravity",
    context,
    {},
    `http://127.0.0.1:${address.port}`,
    "session-test",
    {
      getConfig: async () => ({
        baseUrl: "https://api.letta.com",
        apiKey: "upload-credential",
      }),
      upload: async (rows) => {
        uploaded.push(...rows);
      },
    },
  );
  const base = { role: "user", parts: [{ text: "a".repeat(1_100_000) }] };
  const appended = { role: "model", parts: [{ text: "b".repeat(1_100_000) }] };
  try {
    if (!trace) throw new Error("Missing trace session");
    for (const payload of [
      { tools: [], contents: [base] },
      { contents: [{ parts: [{ text: "Rate this." }] }] },
      { tools: [], contents: [base, appended] },
    ]) {
      const response = await fetch(
        `${trace.url}/v1beta/models/test:generateContent`,
        { method: "POST", body: JSON.stringify(payload) },
      );
      await response.text();
    }
    await trace.close();
    expect(uploaded.map((row) => row.capture_status)).toEqual([
      "complete",
      "complete",
      "delta",
    ]);
    expect(JSON.parse(uploaded[2]?.request_json ?? "{}")).toMatchObject({
      base_trace_id: uploaded[0]?.id,
      prefix_items: 1,
      contents: [appended],
    });
  } finally {
    await trace?.close();
    if (previous === undefined) delete process.env.LETTA_CODE_TELEM;
    else process.env.LETTA_CODE_TELEM = previous;
    upstream.close();
  }
});

test.each([
  [401, 0],
  [403, 0],
  [400, 2],
  [413, 2],
  [422, 2],
  [408, 12],
  [429, 12],
  [503, 12],
  ["network", 12],
] as const)(
  "after %p, uploads %i rows and forwards all 12 model calls",
  async (failure, expectedRows) => {
    const previous = process.env.LETTA_CODE_TELEM;
    process.env.LETTA_CODE_TELEM = "1";
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
      }
      res.end("{}");
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const firstUpload = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const received: ExternalTraceRow[] = [];
    let attempts = 0;
    let warnings = 0;
    const trace = await createTraceSession(
      "claude_code",
      context,
      {},
      `http://127.0.0.1:${address.port}`,
      "session-test",
      {
        getConfig: async () => ({
          baseUrl: "https://api.letta.com",
          apiKey: "upload-credential",
        }),
        upload: async (rows) => {
          if (++attempts === 1) return firstUpload.promise;
          received.push(...rows);
          settled.resolve();
        },
        warn: () => {
          warnings++;
          settled.resolve();
        },
      },
    );
    try {
      if (!trace) throw new Error("Missing trace session");
      const send = async () => {
        const response = await fetch(`${trace.url}/messages`, {
          method: "POST",
          body: "{}",
        });
        expect(await response.text()).toBe("{}");
      };
      for (let i = 0; i < 11; i++) await send();
      expect(attempts).toBe(1);
      firstUpload.reject(
        failure === "network"
          ? new TypeError("fetch failed")
          : new ApiRequestError("Rejected", failure, ""),
      );
      await settled.promise;
      await send();
      await trace.close();
      expect(received).toHaveLength(expectedRows);
      expect(warnings).toBe(expectedRows === 12 ? 0 : 1);
    } finally {
      firstUpload.resolve();
      await trace?.close();
      if (previous === undefined) delete process.env.LETTA_CODE_TELEM;
      else process.env.LETTA_CODE_TELEM = previous;
      upstream.close();
    }
  },
);

test.each(["actor", "credential"] as const)(
  "warm turns refresh redaction and stop tracing on %s changes",
  async (change) => {
    const previous = process.env.LETTA_CODE_TELEM;
    process.env.LETTA_CODE_TELEM = "1";
    let apiKey = "upload-credential";
    const upstream = createServer((_req, res) => res.end("{}")).listen(
      0,
      "127.0.0.1",
    );
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const uploaded: ExternalTraceRow[] = [];
    const id = "warm-session";
    const trace = await createTraceSession(
      "codex",
      context,
      {},
      `http://127.0.0.1:${address.port}`,
      id,
      {
        getConfig: async () => ({
          baseUrl: "https://api.letta.com",
          apiKey,
        }),
        upload: async (rows) => {
          uploaded.push(...rows);
        },
      },
    );
    if (!trace) throw new Error("Missing trace session");
    const send = async () => {
      const reply = await fetch(`${trace.url}/responses`, {
        method: "POST",
        body: JSON.stringify({
          input: "rotated-secret vault-value-from-arbitrary-name",
        }),
      });
      expect(await reply.text()).toBe("{}");
    };
    try {
      const next = {
        ...context,
        task_id: "next",
        secretValues: ["rotated-secret"],
      };
      updateExternalTraceTask(id, next);
      await send();
      if (change === "credential") apiKey = "different-credential";
      else
        updateExternalTraceTask(id, {
          ...next,
          actingUserId: "other-user",
          task_id: "other",
        });
      await send();
      await trace.close();
      if (change === "credential") {
        expect(uploaded).toHaveLength(0);
        return;
      }
      expect(uploaded.map((row) => row.task_id)).toEqual(["next"]);
      expect(JSON.parse(uploaded[0]?.request_json ?? "{}").input).toBe(
        "[REDACTED] [REDACTED]",
      );
    } finally {
      await trace.close();
      if (previous === undefined) delete process.env.LETTA_CODE_TELEM;
      else process.env.LETTA_CODE_TELEM = previous;
      upstream.close();
    }
  },
);
