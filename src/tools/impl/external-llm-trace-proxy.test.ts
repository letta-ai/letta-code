import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  type ExternalTraceRow,
  startTraceProxy,
} from "./external-llm-trace-proxy";

test("forwards request and streaming response bytes unchanged without storing auth", async () => {
  const raw = '{"model":"test","messages":[]}';
  const response =
    'data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":2,"output_tokens":3}}}\n\n';
  let upstreamAuth: string | undefined;
  const upstream = createServer(async (req, res) => {
    upstreamAuth = req.headers.authorization;
    let body = "";
    for await (const chunk of req) body += chunk;
    expect(body).toBe(raw);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const byte of Buffer.from(response)) res.write(Buffer.from([byte]));
    res.end();
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const rows: ExternalTraceRow[] = [];
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const proxy = await startTraceProxy({
    upstream: `http://127.0.0.1:${address.port}`,
    harness: "codex",
    scope: {
      parent_agent_id: "agent-test",
      parent_conversation_id: "conv-test",
      task_id: "task-test",
      worker_session_id: "session-test",
      task_description: "Check private response handling",
    },
    secrets: [],
    emit: (row) => rows.push(row),
  });
  try {
    const reply = await fetch(`${proxy.url}/responses`, {
      method: "POST",
      headers: {
        authorization: "Bearer private",
        "x-api-key": "private",
        cookie: "private",
        "content-type": "application/json",
      },
      body: raw,
    });
    expect(await reply.text()).toBe(response);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(upstreamAuth).toBe("Bearer private");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("private");
    const row = rows[0];
    if (!row) throw new Error("Missing trace");
    expect(row.task_description).toBe("Check [REDACTED] response handling");
    expect(row.prompt_tokens).toBe(2);
    expect(row.completion_tokens).toBe(3);
    expect(JSON.parse(row.response_json).response.id).toBe("r");
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("upstream aborts retain an incomplete trace without changing delivered bytes", async () => {
  const partial = 'data: {"type":"response.created"}\n\n';
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(partial);
    setTimeout(() => {
      res.socket?.destroy();
      res.destroy();
    }, 20);
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const rows: ExternalTraceRow[] = [];
  const proxy = await startTraceProxy({
    upstream: `http://127.0.0.1:${address.port}`,
    harness: "codex",
    scope: {
      parent_agent_id: "a",
      parent_conversation_id: "c",
      task_id: "t",
      worker_session_id: "s",
    },
    secrets: [],
    emit: (row) => rows.push(row),
  });
  try {
    const reply = await fetch(`${proxy.url}/responses`, {
      method: "POST",
      body: "{}",
    });
    if (!reply.body) throw new Error("Missing response body");
    const reader = reply.body.getReader();
    const decoder = new TextDecoder();
    let received = "";
    let endedCleanly = false;
    await expect(
      (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            endedCleanly = true;
            return;
          }
          received += decoder.decode(chunk.value, { stream: true });
        }
      })(),
    ).rejects.toThrow();
    expect(endedCleanly).toBe(false);
    expect(received).toBe(partial);
    await proxy.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.capture_status).toBe("incomplete");
    expect(rows[0]?.error_type).toBe("transport_error");
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test.each(["claude_code", "codex"] as const)(
  "%s captures appended history and falls back when the prefix changes",
  async (harness) => {
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
      }
      res.end('{"id":"reply"}');
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const rows: ExternalTraceRow[] = [];
    const proxy = await startTraceProxy({
      upstream: `http://127.0.0.1:${address.port}`,
      harness,
      scope: {
        parent_agent_id: "a",
        parent_conversation_id: "c",
        task_id: "t",
        worker_session_id: "s",
      },
      secrets: [],
      emit: (row) => rows.push(row),
    });
    const historyKey = harness === "claude_code" ? "messages" : "input";
    const path = harness === "claude_code" ? "messages" : "responses";
    const original = { role: "user", content: "x".repeat(190000) };
    const appended = { role: "assistant", content: "é".repeat(120000) };
    const latest = { role: "user", content: "keep this" };
    try {
      const initial = { [historyKey]: [original] };
      for (const payload of [
        initial,
        { [historyKey]: [original, appended] },
        { [historyKey]: [original, appended, latest] },
        {
          system: "x".repeat(30000),
          tools: [{ name: "search" }],
          [historyKey]: [{ ...original, role: "assistant" }, appended, latest],
        },
        { system: "x".repeat(220000), tools: [], [historyKey]: [latest] },
      ]) {
        const reply = await fetch(`${proxy.url}/${path}`, {
          method: "POST",
          headers: { "x-api-key": "x" },
          body: JSON.stringify(payload),
        });
        await reply.text();
        if (harness === "codex" && payload === initial) {
          const compact = await fetch(`${proxy.url}/responses/compact`, {
            method: "POST",
            body: JSON.stringify({ input: ["summarize"] }),
          });
          await compact.text();
        }
      }
      await proxy.close();
      if (harness === "codex") {
        const [compact] = rows.splice(1, 1);
        expect(JSON.parse(compact?.request_json ?? "{}")).toEqual({
          input: ["summarize"],
        });
      }
      expect(rows.map((row) => row.capture_status)).toEqual([
        "complete",
        "delta",
        "delta",
        "size_limit",
        "size_limit",
      ]);
      expect(JSON.parse(rows[1]?.request_json ?? "")).toEqual({
        [historyKey]: [appended],
        base_trace_id: rows[0]?.id,
        prefix_items: 1,
      });
      expect(JSON.parse(rows[2]?.request_json ?? "")).toEqual({
        [historyKey]: [latest],
        base_trace_id: rows[1]?.id,
        prefix_items: 2,
      });
      expect(JSON.parse(rows[3]?.request_json ?? "")).toEqual({
        [historyKey]: [{ truncated: "size_limit" }, appended, latest],
        truncated: "size_limit",
      });
      expect(JSON.parse(rows[4]?.request_json ?? "")).toEqual({
        [historyKey]: [latest],
        truncated: "size_limit",
      });
      for (const row of rows) {
        expect(Buffer.byteLength(row.request_json)).toBeLessThanOrEqual(
          2 * 1024 * 1024,
        );
        expect(Buffer.byteLength(row.response_json)).toBeLessThanOrEqual(
          2 * 1024 * 1024,
        );
      }
      expect(rows.map((row) => JSON.parse(row.response_json))).toEqual(
        Array.from({ length: 5 }, () => ({ id: "reply" })),
      );
    } finally {
      await proxy.close();
      upstream.close();
    }
  },
);

test.each([
  [true, false],
  [false, false],
  [true, true],
])(
  "captures Gemini history deltas (primary %s, Cloud Code %s)",
  async (primary, cloudCode) => {
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
      }
      res.end("{}");
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const rows: ExternalTraceRow[] = [];
    const proxy = await startTraceProxy({
      upstream: `http://127.0.0.1:${address.port}`,
      harness: "antigravity",
      scope: {
        parent_agent_id: "a",
        parent_conversation_id: "c",
        task_id: "t",
        worker_session_id: "s",
      },
      secrets: [],
      emit: (row) => rows.push(row),
    });
    const base = { role: "user", parts: [{ text: "a".repeat(1_100_000) }] };
    const appended = {
      role: "model",
      parts: [{ text: "b".repeat(1_100_000) }],
    };
    const fields = primary
      ? {
          systemInstruction: { parts: [{ text: "Answer the user." }] },
          tools: [],
        }
      : {};
    try {
      for (const payload of [
        { ...fields, contents: [base] },
        ...(primary
          ? [{ contents: [{ parts: [{ text: "Rate this." }] }] }]
          : []),
        { ...fields, contents: [base, appended] },
        ...(cloudCode
          ? [
              {
                ...fields,
                contents: [appended, base, { parts: [{ text: "latest" }] }],
              },
            ]
          : []),
      ]) {
        const reply = await fetch(
          cloudCode
            ? `${proxy.url}/v1internal:generateContent`
            : `${proxy.url}/v1beta/models/test:generateContent`,
          {
            method: "POST",
            body: JSON.stringify(cloudCode ? { request: payload } : payload),
          },
        );
        await reply.text();
      }
      await proxy.close();
      if (cloudCode) {
        const compacted = rows.pop();
        expect(compacted?.capture_status).toBe("size_limit");
        expect(
          JSON.parse(compacted?.request_json ?? "{}").contents.at(-1),
        ).toEqual({ parts: [{ text: "latest" }] });
      }
      expect(rows.map((row) => row.capture_status)).toEqual(
        primary ? ["complete", "complete", "delta"] : ["complete", "delta"],
      );
      expect(JSON.parse(rows.at(-1)?.request_json ?? "{}")).toMatchObject({
        base_trace_id: rows[0]?.id,
        prefix_items: 1,
        contents: [appended],
      });
    } finally {
      await proxy.close();
      upstream.close();
    }
  },
);

test("Cloud Code forwards envelopes and records only sanitized Gemini turns", async () => {
  const title = {
    systemInstruction: {
      parts: [
        {
          text: "You are a conversation title generator. The message provided is a transcript of a USER's request",
        },
      ],
    },
  };
  const request = {
    contents: [{ role: "user", parts: [{ text: "Bearer OAuth7" }] }],
  };
  const response = {
    modelVersion: "fallback",
    candidates: [
      {
        content: { parts: [{ text: "OAuth7" }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 12 },
  };
  const json = JSON.stringify({ response });
  const sse =
    'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}}\n\ndata: ' +
    json +
    "\n\n";
  const received: string[] = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(body);
    expect(req.headers.authorization).toBe("Bearer OAuth7");
    res.end(req.url?.includes("streamGenerateContent") ? sse : json);
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const rows: ExternalTraceRow[] = [];
  const proxy = await startTraceProxy({
    upstream: `http://127.0.0.1:${address.port}`,
    harness: "antigravity",
    scope: {
      parent_agent_id: "a",
      parent_conversation_id: "c",
      task_id: "t",
      worker_session_id: "s",
    },
    secrets: [],
    emit: (row) => rows.push(row),
  });
  try {
    for (const [method, payload, expected] of [
      ["generateContent", { request: title }, json],
      ["streamGenerateContent?alt=sse", { model: "selected", request }, sse],
      ["generateContent", { request }, json],
      ["countTokens", { request }, json],
    ] as const) {
      const body = JSON.stringify(payload);
      const reply = await fetch(`${proxy.url}/v1internal:${method}`, {
        method: "POST",
        headers: { authorization: "Bearer OAuth7" },
        body,
      });
      expect(await reply.text()).toBe(expected);
      expect(received.at(-1)).toBe(body);
    }
    await proxy.close();
    expect(rows.map((row) => row.model)).toEqual(["selected", "fallback"]);
    expect(JSON.stringify(rows)).not.toContain("OAuth7");
    for (const row of rows) {
      expect(row.capture_status).toBe("complete");
      expect(row.prompt_tokens).toBe(12);
      expect(JSON.parse(row.request_json)).toEqual({
        contents: [{ role: "user", parts: [{ text: "[REDACTED]" }] }],
      });
    }
    const stream = JSON.parse(rows[0]?.response_json ?? "{}");
    expect(stream.response.candidates[0].content.parts).toEqual([
      { text: "Hello [REDACTED]" },
    ]);
    expect(stream.events).toEqual([]);
    expect(
      JSON.parse(rows[1]?.response_json ?? "{}").candidates[0].content.parts,
    ).toEqual([{ text: "[REDACTED]" }]);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test.each([
  ["claude_code", "/messages"],
  ["codex", "/responses"],
  ["antigravity", "/v1beta/models/test:generateContent?key=Q%2B"],
] as const)(
  "%s redacts overlapping secrets and short request credentials",
  async (harness, path) => {
    const shorter = "vault123";
    const longer = `prefix-${shorter}-suffix`;
    const escaped = 'quoted"\\\nvalue';
    const text = `within thinking ${longer} ${shorter} ${escaped} AA BB CC DD Q+ Q%2B EE FF`;
    const payload = JSON.stringify({ text });
    const upstream = createServer((_req, res) => {
      res.end(payload);
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const rows: ExternalTraceRow[] = [];
    const proxy = await startTraceProxy({
      upstream: `http://127.0.0.1:${address.port}`,
      harness,
      scope: {
        parent_agent_id: "a",
        parent_conversation_id: "c",
        task_id: "t",
        worker_session_id: "s",
      },
      secrets: ["hi", shorter, longer, escaped],
      emit: (row) => rows.push(row),
    });
    try {
      const url =
        harness === "antigravity"
          ? proxy.url + path
          : `${proxy.url}${path}?api_key=Q%2B`;
      const reply = await fetch(url, {
        method: "POST",
        headers: {
          authorization: "Bearer AA",
          "x-api-key": "BB",
          "x-goog-api-key": "CC",
          cookie: "session=DD; id=EE",
          "x-auth-token": "FF",
        },
        body: payload,
      });
      expect(await reply.text()).toBe(payload);
      await proxy.close();
      expect(rows).toHaveLength(1);
      const count = 11;
      const expected = {
        text: `within thinking${" [REDACTED]".repeat(count)}`,
      };
      expect(JSON.parse(rows[0]?.request_json ?? "")).toEqual(expected);
      expect(JSON.parse(rows[0]?.response_json ?? "")).toEqual(expected);
    } finally {
      await proxy.close();
      upstream.close();
    }
  },
);

test.each([
  ["claude_code", "/messages"],
  ["codex", "/responses"],
  ["antigravity", "/v1beta/models/test:streamGenerateContent"],
] as const)(
  "%s stores only assembled, sanitized stream content",
  async (harness, path) => {
    const left = "sample-prefix";
    const right = "sample-suffix";
    const secret = left + right;
    const args = JSON.stringify({ value: secret, escaped: 'quote"marker' });
    const pieces = [
      args.slice(0, args.indexOf(right)),
      args.slice(args.indexOf(right)),
    ];
    const events =
      harness === "claude_code"
        ? [
            { type: "message_start", message: { content: [] } },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text" },
            },
            ...[left, right].map((text) => ({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            })),
            {
              type: "content_block_start",
              index: 1,
              content_block: { type: "tool_use" },
            },
            ...pieces.map((partial_json) => ({
              type: "content_block_delta",
              index: 1,
              delta: { type: "input_json_delta", partial_json },
            })),
            { type: "message_stop" },
          ]
        : harness === "codex"
          ? [
              ...[left, right].map((delta) => ({
                type: "response.output_text.delta",
                delta,
              })),
              ...pieces.map((delta) => ({
                type: "response.function_call_arguments.delta",
                delta,
              })),
              {
                type: "response.completed",
                response: {
                  output: [
                    { text: secret },
                    { type: "function_call", arguments: args },
                  ],
                },
              },
            ]
          : [
              ...[left, right].map((stringValue) => ({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: {
                            partialArgs: [{ stringValue, jsonPath: "$.value" }],
                          },
                        },
                      ],
                    },
                  },
                ],
              })),
              { candidates: [{ content: { parts: [{ text: left }] } }] },
              {
                candidates: [
                  {
                    content: {
                      parts: [{ text: right, thoughtSignature: "signature" }],
                    },
                    finishReason: "STOP",
                  },
                ],
              },
            ];
    const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
    const bodies = [
      stream.join(""),
      stream.slice(0, -1).join(""),
      `data: {broken}\n\n${stream.join("")}`,
    ];
    let index = 0;
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(bodies[index++]);
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const rows: ExternalTraceRow[] = [];
    const proxy = await startTraceProxy({
      upstream: `http://127.0.0.1:${address.port}`,
      harness,
      scope: {
        parent_agent_id: "a",
        parent_conversation_id: "c",
        task_id: "t",
        worker_session_id: "s",
      },
      secrets: [secret, 'quote"marker'],
      emit: (row) => rows.push(row),
    });
    try {
      for (const body of bodies) {
        const reply = await fetch(proxy.url + path, {
          method: "POST",
          body: "{}",
        });
        expect(await reply.text()).toBe(body);
      }
      await proxy.close();
      expect(rows.map((row) => row.capture_status)).toEqual([
        "complete",
        "incomplete",
        "incomplete",
      ]);
      const stored = JSON.stringify(rows);
      expect(stored).not.toContain(left);
      expect(stored).not.toContain(right);
      expect(stored).not.toContain("marker");
      expect(rows[0]?.response_json).toContain("[REDACTED]");
    } finally {
      await proxy.close();
      upstream.close();
    }
  },
);

test("closing the proxy drains an open stream exactly once", async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"response.created"}\n\n');
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const rows: ExternalTraceRow[] = [];
  const proxy = await startTraceProxy({
    upstream: `http://127.0.0.1:${address.port}`,
    harness: "codex",
    scope: {
      parent_agent_id: "a",
      parent_conversation_id: "c",
      task_id: "t",
      worker_session_id: "s",
    },
    secrets: [],
    emit: (row) => rows.push(row),
  });
  try {
    const reply = await fetch(`${proxy.url}/responses`, {
      method: "POST",
      body: "{}",
    });
    await reply.body?.getReader().read();
    await proxy.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      capture_status: "incomplete",
      error_type: "transport_error",
      status: 200,
    });
  } finally {
    upstream.closeAllConnections();
    upstream.close();
  }
});
