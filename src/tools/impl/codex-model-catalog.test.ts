import { afterEach, beforeAll, expect, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import {
  __resetCodexSessionsForTests,
  listCodexModels,
  runCodexTurn,
  sendCodexMessage,
  startCodexTurn,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";
import { classifyExternalCodingAgentStartupError } from "./external-coding-agent";

beforeAll(() => settingsManager.initialize());
afterEach(() => __resetCodexSessionsForTests());

const options = { prompt: "Work", parentAgentId: "parent", cwd: "/repo" };
const model = {
  id: "gpt-5.4-id",
  model: "gpt-5.4",
  isDefault: true,
  supportedReasoningEfforts: ["low", "medium", "high"].map(
    (reasoningEffort) => ({
      reasoningEffort,
    }),
  ),
};

test.each([
  ["an empty catalog", []],
  ["a missing effort list", [{ model: model.model }]],
  ["an unlisted model", [{ ...model, id: "other", model: "other" }]],
])("forwards a new reasoning effort with %s", async (_, models) => {
  const fake = new FakeCodexTransport();
  fake.models = models;
  const reasoningEffort = "future-effort";
  const turn = await startCodexTurn(
    { ...options, model: model.model, reasoningEffort },
    { createTransport: () => fake.transport() },
  );
  expect(
    fake.requests.find((r) => r.method === "thread/start")?.params,
  ).toMatchObject({ config: { model_reasoning_effort: reasoningEffort } });
  expect(
    fake.requests.find((r) => r.method === "turn/start")?.params,
  ).toMatchObject({ effort: reasoningEffort });
  fake.complete();
  expect((await turn.completion).success).toBe(true);
});

test("enforces an explicitly empty effort list on the resolved model", async () => {
  const fake = new FakeCodexTransport();
  fake.startedModel = model.model;
  fake.models = [{ ...model, supportedReasoningEfforts: [] }];
  await expect(
    startCodexTurn(
      { ...options, model: "alias", reasoningEffort: "persistent" },
      { createTransport: () => fake.transport() },
    ),
  ).rejects.toThrow(
    'Codex model gpt-5.4 does not support reasoning_effort "persistent". Supported values are (none).',
  );
  expect(fake.requests.map(({ method }) => method)).not.toContain("turn/start");
  expect(fake.killed).toBe(true);
});

test("disposes a cold follow-up with an unsupported effort for the resumed model", async () => {
  const fake = new FakeCodexTransport();
  fake.resumedModel = model.model;
  fake.models = [model];
  await expect(
    sendCodexMessage(
      { ...options, threadId: "thread-1", reasoningEffort: "none" },
      { createTransport: () => fake.transport() },
    ),
  ).rejects.toThrow(
    'Codex model gpt-5.4 does not support reasoning_effort "none". Supported values are low, medium, high.',
  );
  expect(fake.requests.map(({ method }) => method).slice(3)).toEqual([
    "thread/resume",
    "model/list",
  ]);
  expect(fake.killed).toBe(true);
});

const noModels =
  "No models are available. Set `model` explicitly or check your model catalog configuration.";

function catalogServer(code: string, status = 400, onRequest?: () => void) {
  const requests: Headers[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.headers);
      onRequest?.();
      return Response.json({ error: { code } }, { status });
    },
  });
  return {
    requests,
    url: server.url.origin,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

function unavailable(url: string, base = url) {
  const fake = new FakeCodexTransport();
  fake.threadError = { message: noModels };
  fake.configRead = {
    config: {
      model_provider: "example",
      model_providers: {
        example: {
          name: "Example",
          base_url: base,
          model_catalog_url: `${url}/models`,
          wire_api: "responses",
          env_key: "TEST_KEY",
          http_headers: { "X-Team": "test-team" },
          supports_websockets: false,
        },
      },
    },
    origins: {
      "model_providers.example.model_catalog_url": {
        name: { type: "sessionFlags" },
      },
    },
  };
  return fake;
}

test.each(["chatgpt_not_connected", "chatgpt_reconnect_required"])(
  "reports %s as a sign-in failure for both startup and discovery",
  async (code) => {
    using server = catalogServer(code);
    const fake = unavailable(server.url);
    const result = await runCodexTurn(options, {
      createTransport: () => fake.transport(),
    });
    expect(classifyExternalCodingAgentStartupError(result.error ?? "")).toBe(
      "not_signed_in",
    );
    expect(fake.killed).toBe(true);
    const discovery = unavailable(server.url);
    await expect(
      listCodexModels(options.cwd, {}, () => discovery.transport()),
    ).rejects.toThrow(result.error);
    expect(discovery.killed).toBe(true);
    expect(server.requests).toHaveLength(2);
  },
);

test("retries a traced launch with the bundled catalog and keeps the proxy alive through the turn", async () => {
  using server = catalogServer("codex_api_key_catalog_unsupported");
  const proxy = "http://127.0.0.1:9876";
  const first = unavailable(server.url);
  const traced = unavailable(server.url, proxy);
  const retry = new FakeCodexTransport();
  const transports = [first, traced, retry];
  let closed = false;
  let sessionId: string | undefined;
  let args: string[] = [];
  const addedHeaders: string[] = [];
  const turn = await startCodexTurn(
    {
      ...options,
      skillRoots: ["/skills"],
      traceContext: {
        parent_agent_id: "parent",
        parent_conversation_id: "conversation",
        task_id: "task",
      },
    },
    {
      env: { TEST_KEY: "test" },
      createTransport: ({ configArgs, env }) => {
        args = configArgs ?? [];
        addedHeaders.push(
          ...Object.keys(env).filter((key) =>
            key.startsWith("LETTA_CODEX_HEADER_"),
          ),
        );
        const next = transports.shift();
        if (!next) throw new Error("unexpected retry");
        return next.transport();
      },
      createTrace: async () => ({
        url: proxy,
        baseUrl: server.url,
        close: async () => {
          closed = true;
        },
        setSessionId: (id) => {
          sessionId = id;
        },
      }),
    },
  );
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]?.get("Authorization")).toBe("Bearer test");
  expect(server.requests[0]?.get("X-Team")).toBe("test-team");
  expect(args).toContain(`model_providers.example.base_url="${proxy}"`);
  expect(args).toContain('model_providers.example.env_key="TEST_KEY"');
  expect(args).toContain('model_providers.example.wire_api="responses"');
  expect(args).toContain("model_providers.example.supports_websockets=false");
  expect(args.join(" ")).not.toContain("model_catalog_url");
  expect(addedHeaders).toEqual([]);
  expect(args).toContain(
    'model_providers.example.http_headers={"X-Team"="test-team"}',
  );
  expect(traced.killed).toBe(true);
  expect(closed).toBe(false);
  expect(sessionId).toBe(turn.threadId);
  expect(retry.requests.map((r) => r.method)).toContain(
    "skills/extraRoots/set",
  );
  retry.complete();
  expect((await turn.completion).success).toBe(true);
  __resetCodexSessionsForTests();
  expect(closed).toBe(true);
});

test("resumes the original thread once after a catalog outage", async () => {
  using server = catalogServer("unavailable", 503);
  const first = unavailable(server.url);
  const retry = new FakeCodexTransport();
  const receipt = await sendCodexMessage(
    { ...options, threadId: "existing" },
    {
      createTransport: ({ configArgs }) =>
        configArgs?.length ? retry.transport() : first.transport(),
    },
  );
  expect(receipt.threadId).toBe("existing");
  expect(first.killed).toBe(true);
  expect(server.requests).toHaveLength(1);
  retry.complete();
  expect((await receipt.completion)?.success).toBe(true);
});

test("a second empty catalog ends discovery without probing again", async () => {
  using server = catalogServer("chatgpt_catalog_unavailable");
  const first = unavailable(server.url);
  const retry = unavailable(server.url);
  const models = await listCodexModels(options.cwd, {}, ({ configArgs }) =>
    configArgs?.length ? retry.transport() : first.transport(),
  );
  expect(models).toEqual([]);
  expect(first.killed && retry.killed).toBe(true);
  expect(server.requests).toHaveLength(1);
});

test("returns bundled models when the catalog endpoint is unreachable", async () => {
  const server = catalogServer("unavailable");
  server[Symbol.dispose]();
  const first = unavailable(server.url);
  const retry = new FakeCodexTransport();
  retry.models = [model];
  expect(
    await listCodexModels(options.cwd, {}, ({ configArgs }) =>
      configArgs?.length ? retry.transport() : first.transport(),
    ),
  ).toEqual([model]);
});

test("does not send provider credentials to a different origin", async () => {
  using server = catalogServer("unavailable", 503);
  const first = unavailable(server.url, "https://example.com");
  await expect(
    startCodexTurn(options, {
      env: { TEST_KEY: "test" },
      createTransport: () => first.transport(),
    }),
  ).rejects.toThrow(noModels);
  expect(server.requests).toHaveLength(0);
});

test("a cold resume restores only the bundled provider for the configured account", async () => {
  using server = catalogServer("unavailable", 503);
  const first = unavailable(server.url);
  first.threadError = {
    message: "Provider missing",
    data: {
      type: "modelProviderNotConfigured",
      modelProvider: "letta_bundled_example",
    },
  };
  const retry = new FakeCodexTransport();
  retry.savedProvider = "letta_bundled_example";
  const turn = await startCodexTurn(
    { ...options, resumeThreadId: "existing" },
    {
      createTransport: ({ configArgs }) =>
        configArgs?.includes('model_provider="letta_bundled_example"')
          ? retry.transport()
          : first.transport(),
    },
  );
  expect(turn.threadId).toBe("existing");
  expect(server.requests).toHaveLength(0);
  retry.complete();
  expect((await turn.completion).success).toBe(true);
});

test("cancelling during the catalog probe stops startup without another process", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  using server = catalogServer("unavailable", 503, () =>
    controller.abort(reason),
  );
  const first = unavailable(server.url);
  let launches = 0;
  await expect(
    startCodexTurn(
      { ...options, signal: controller.signal },
      {
        createTransport: () => {
          launches++;
          return first.transport();
        },
      },
    ),
  ).rejects.toBe(reason);
  expect(first.killed).toBe(true);
  expect(launches).toBe(1);
});

test("a rejected fallback propagates the second failure without another probe", async () => {
  using server = catalogServer("unavailable", 503);
  const first = unavailable(server.url);
  const retry = unavailable(server.url);
  retry.threadError = { message: `${noModels} Retry failed.` };
  await expect(
    startCodexTurn(options, {
      createTransport: ({ configArgs }) =>
        configArgs?.length ? retry.transport() : first.transport(),
    }),
  ).rejects.toThrow("Retry failed");
  expect(server.requests).toHaveLength(1);
  expect(first.killed && retry.killed).toBe(true);
});

test.each(["saved", "default"])(
  "file-backed cold resume keeps the provider and uses the %s model",
  async (source) => {
    using server = catalogServer("unavailable", 503);
    const first = unavailable(server.url);
    if (first.configRead) delete first.configRead.origins;
    const retry = new FakeCodexTransport();
    first.savedProvider = retry.savedProvider = "example";
    first.resumedModel = retry.resumedModel =
      source === "saved" ? "gpt-5.3" : undefined;
    retry.models = [model];
    const turn = await startCodexTurn(
      { ...options, resumeThreadId: "existing" },
      {
        createTransport: ({ configArgs }) =>
          configArgs?.length ? retry.transport() : first.transport(),
      },
    );
    expect(turn.threadId).toBe("existing");
    expect(
      retry.requests.find((r) => r.method === "thread/resume")?.params,
    ).toEqual({
      threadId: "existing",
      cwd: options.cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      excludeTurns: true,
      config: { "features.concurrent_reasoning_summaries": true },
      model: retry.resumedModel ?? model.model,
    });
    expect(server.requests).toHaveLength(1);
    retry.complete();
    expect((await turn.completion).success).toBe(true);
  },
);
