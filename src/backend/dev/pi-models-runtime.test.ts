import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLocalModels } from "@/backend/local/local-model-config";
import { createOrUpdateLocalProvider } from "@/backend/local/local-provider-auth-store";
import { resolvePiModelForAgent } from "./pi-model-factory";
import { LocalPiModelsRuntime } from "./pi-models-runtime";
import { getPiProviderSpec } from "./pi-provider-registry";

interface FakeOllamaModel {
  id: string;
  capabilities: string[];
  contextLength?: number;
}

interface FakeOllamaServer {
  url: string;
  chatBodies: Array<Record<string, unknown>>;
  setDefaultRuntimeContext?(modelId: string, contextLength: number): void;
  stop(): void;
}

function sseChatResponse(modelId: string): Response {
  const chunk = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const body = [
    chunk({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "ok" },
          finish_reason: null,
        },
      ],
    }),
    chunk({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function startFakeOllama(models: FakeOllamaModel[]): FakeOllamaServer {
  const chatBodies: Array<Record<string, unknown>> = [];
  const runtimeContexts = new Map<string, number>();
  const defaultRuntimeContexts = new Map(
    models.map((model) => [
      model.id,
      Math.min(model.contextLength ?? 128000, 128000),
    ]),
  );
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/tags") {
        return Response.json({
          models: models.map((model) => ({ name: model.id })),
        });
      }
      if (url.pathname === "/api/ps") {
        return Response.json({
          models: [...runtimeContexts].map(([name, context_length]) => ({
            name,
            context_length,
          })),
        });
      }
      if (url.pathname === "/api/generate") {
        const body = (await request.json()) as Record<string, unknown>;
        const model = models.find((entry) => entry.id === body.model);
        if (!model) return new Response("not found", { status: 404 });
        runtimeContexts.set(model.id, defaultRuntimeContexts.get(model.id)!);
        return Response.json({ model: model.id, done: true });
      }
      if (url.pathname === "/api/show") {
        const body = (await request.json()) as { model: string };
        const model = models.find((entry) => entry.id === body.model);
        if (!model) return new Response("not found", { status: 404 });
        return Response.json({
          capabilities: model.capabilities,
          ...(model.contextLength
            ? {
                model_info: {
                  "general.architecture": "testarch",
                  "testarch.context_length": model.contextLength,
                },
              }
            : {}),
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = (await request.json()) as Record<string, unknown>;
        chatBodies.push(body);
        return sseChatResponse(String(body.model));
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://localhost:${server.port}`,
    chatBodies,
    setDefaultRuntimeContext: (modelId, contextLength) => {
      defaultRuntimeContexts.set(modelId, contextLength);
    },
    stop: () => server.stop(true),
  };
}

const failingDiscoveryFetch = (async () => {
  throw new Error("no local endpoint in tests");
}) as unknown as typeof fetch;

async function setupOllamaStorage(
  serverUrl: string,
  storageDirs: string[],
): Promise<string> {
  const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
  storageDirs.push(storageDir);
  await createOrUpdateLocalProvider({
    providerType: "ollama",
    providerName: "ollama",
    apiKey: "not-needed",
    baseURL: serverUrl,
    storageDir,
  });
  return storageDir;
}

describe("LocalPiModelsRuntime + Ollama provider", () => {
  const storageDirs: string[] = [];
  const servers: FakeOllamaServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) server.stop();
    await Promise.all(
      storageDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("a runtime auth miss is not masked by a parallel factory lookup", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
    storageDirs.push(storageDir);
    await createOrUpdateLocalProvider({
      providerType: "anthropic",
      providerName: "lc-anthropic",
      apiKey: "stored-direct",
      storageDir,
    });
    const runtime = new LocalPiModelsRuntime({ storageDir });
    const originalResolveTurn = runtime.resolveTurn.bind(runtime);
    runtime.resolveTurn = async (providerId, modelId, fallbackModelId) => {
      const result = await originalResolveTurn(
        providerId,
        modelId,
        fallbackModelId,
      );
      return { ...result, auth: undefined };
    };

    const savedEnv = {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      ANTHROPIC_OAUTH_TOKEN: process.env.ANTHROPIC_OAUTH_TOKEN,
    };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_OAUTH_TOKEN;
    try {
      const resolved = await resolvePiModelForAgent(
        "anthropic/claude-opus-4-8",
        { provider_type: "anthropic" },
        { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
      );
      expect(resolved.apiKey).toBeUndefined();
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("radius drops the previous account's catalog when the credential changes", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
    storageDirs.push(storageDir);
    await createOrUpdateLocalProvider({
      providerType: "radius",
      providerName: "radius",
      apiKey: "key-a",
      storageDir,
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.includes("/v1/config")) {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== "Bearer key-a") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({
          baseUrl: "https://gateway.example.test/v1",
          models: [
            {
              id: "account-a-model",
              name: "Account A",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200000,
              maxTokens: 32000,
            },
          ],
        });
      }
      return realFetch(input as never, init);
    }) as typeof fetch;

    try {
      const runtime = new LocalPiModelsRuntime({
        storageDir,
        fetchImpl: failingDiscoveryFetch,
      });
      await runtime.refreshAll();
      expect(runtime.getModel("radius", "account-a-model")).toBeDefined();

      await createOrUpdateLocalProvider({
        providerType: "radius",
        providerName: "radius",
        apiKey: "key-b",
        storageDir,
      });
      const turn = await runtime.resolveTurn("radius", "account-a-model");
      expect(turn.model).toBeUndefined();

      await runtime.refreshAll();
      expect(runtime.getModel("radius", "account-a-model")).toBeUndefined();
      expect(runtime.getModel("radius", "deepseek-v4.1-flash")).toBeDefined();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  for (const provider of ["llama-cpp", "openai-compatible"] as const) {
    test(`parallel ${provider} workers share cold discovery until publication`, async () => {
      const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
      storageDirs.push(storageDir);
      let discoveries = 0;
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          if (new URL(request.url).pathname !== "/v1/models") {
            return new Response(null, { status: 404 });
          }
          discoveries++;
          return Response.json({ data: [{ id: "worker" }] });
        },
      });
      servers.push({ url: "", chatBodies: [], stop: () => server.stop(true) });
      await createOrUpdateLocalProvider({
        providerType: provider === "llama-cpp" ? "llama_cpp" : provider,
        providerName: provider,
        apiKey: "not-needed",
        baseURL: `http://localhost:${server.port}`,
        storageDir,
      });
      const modelsRuntime = new LocalPiModelsRuntime({ storageDir });
      const workers = await Promise.all(
        Array.from({ length: 8 }, () =>
          resolvePiModelForAgent(
            `${provider}/worker`,
            {},
            {
              localProviderAuthStorageDir: storageDir,
              modelsRuntime,
            },
          ),
        ),
      );
      expect(discoveries).toBe(1);
      const published = modelsRuntime.getModel(provider, "worker");
      for (const worker of workers) expect(published).toBe(worker.model);
      await modelsRuntime.refresh(provider);
      expect(discoveries).toBe(2);
    });
  }

  test("a scoped refresh leaves other dynamic providers to refreshAll", async () => {
    const ollamaServer = startFakeOllama([
      { id: "model-a:1b", capabilities: ["completion"] },
    ]);
    servers.push(ollamaServer);
    const llamaRequests: string[] = [];
    const llamaServer = Bun.serve({
      port: 0,
      fetch(request) {
        llamaRequests.push(new URL(request.url).pathname);
        return Response.json({ data: [] });
      },
    });
    servers.push({
      url: "",
      chatBodies: [],
      stop: () => llamaServer.stop(true),
    });
    const storageDir = await setupOllamaStorage(ollamaServer.url, storageDirs);
    await createOrUpdateLocalProvider({
      providerType: "llama_cpp",
      providerName: "llama-cpp",
      apiKey: "not-needed",
      baseURL: `http://localhost:${llamaServer.port}`,
      storageDir,
    });
    const runtime = new LocalPiModelsRuntime({ storageDir });

    runtime.getModels("llama-cpp");
    await runtime.refresh("ollama");
    expect(llamaRequests).toHaveLength(0);
    await runtime.refreshAll();
    expect(llamaRequests.length).toBeGreaterThan(0);
  });

  test("refreshAll never probes unconfigured remote endpoints or mods", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
    storageDirs.push(storageDir);
    const requested: string[] = [];
    const recordingFetch = (async (input: string | URL | Request) => {
      requested.push(String(input));
      throw new Error("no endpoint in tests");
    }) as unknown as typeof fetch;
    const runtime = new LocalPiModelsRuntime({
      storageDir,
      fetchImpl: recordingFetch,
    });

    await runtime.refreshAll();

    expect(requested.some((url) => url.includes("ollama.com"))).toBe(false);
    expect(requested).not.toContain("/v1/models");
  });

  test("endpoint change drops the stored catalog instead of restoring stale models", async () => {
    const serverA = startFakeOllama([
      { id: "model-a:1b", capabilities: ["completion"] },
    ]);
    servers.push(serverA);
    const storageDir = await setupOllamaStorage(serverA.url, storageDirs);
    const runtime = new LocalPiModelsRuntime({ storageDir });

    await runtime.refresh("ollama");
    expect(runtime.getModel("ollama", "model-a:1b")).toBeDefined();

    const serverB = startFakeOllama([]);
    const deadUrl = serverB.url;
    serverB.stop();
    await createOrUpdateLocalProvider({
      providerType: "ollama",
      providerName: "ollama",
      apiKey: "not-needed",
      baseURL: deadUrl,
      storageDir,
    });

    expect(runtime.getModels("ollama")).toHaveLength(0);
    await expect(runtime.refresh("ollama")).rejects.toThrow();
    expect(runtime.getModels("ollama")).toHaveLength(0);
  });

  test("refresh failure retains listings but turn resolution fails closed", async () => {
    const server = startFakeOllama([
      {
        id: "qwen3.6:27b",
        capabilities: ["completion", "vision", "tools", "thinking"],
      },
    ]);
    servers.push(server);
    const storageDir = await setupOllamaStorage(server.url, storageDirs);
    const runtime = new LocalPiModelsRuntime({ storageDir });

    await runtime.refresh("ollama");
    server.stop();

    await expect(runtime.refresh("ollama")).rejects.toThrow();
    const listed = await listLocalModels(storageDir, {
      fetch: failingDiscoveryFetch,
      modelsRuntime: runtime,
    });
    expect(listed.some((model) => model.handle === "ollama/qwen3.6:27b")).toBe(
      true,
    );
    await expect(
      resolvePiModelForAgent(
        "ollama/qwen3.6:27b",
        {},
        { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
      ),
    ).rejects.toThrow(/Refusing to send the prompt/i);
  });

  test("keyless OpenAI-compatible discovery does not send the sentinel as Bearer auth", async () => {
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [{ id: "keyless-model" }] });
        }
        if (url.pathname === "/v1/chat/completions") {
          return sseChatResponse("keyless-model");
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push({ url: "", chatBodies: [], stop: () => server.stop(true) });
    const storageDir = await mkdtemp(
      join(tmpdir(), "pi-openai-compatible-keyless-"),
    );
    storageDirs.push(storageDir);
    await createOrUpdateLocalProvider({
      providerType: "openai-compatible",
      providerName: "openai-compatible",
      apiKey: "not-needed",
      baseURL: `http://localhost:${server.port}`,
      storageDir,
    });
    const runtime = new LocalPiModelsRuntime({ storageDir });

    await runtime.refresh("openai-compatible");

    const resolved = await resolvePiModelForAgent(
      "openai-compatible/keyless-model",
      { provider_type: "openai-compatible" },
      { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
    );
    const published = runtime.getModel("openai-compatible", "keyless-model");
    if (!published) throw new Error("Expected keyless model to be published");
    expect(resolved.model).toBe(published);
    const result = await runtime
      .streamSimple(
        resolved.model,
        {
          messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
        },
        { apiKey: resolved.apiKey, maxRetries: 0 },
      )
      .result();
    expect(result.stopReason).toBe("stop");
    expect(authorizations).toEqual([null, null]);
  });

  test("env-configured OpenAI-compatible discovery preserves advertised limits and image support with bearer auth", async () => {
    const authorizations: Array<string | null> = [];
    const visionModels = [
      { id: "inputs", input_modalities: ["IMAGE"] },
      { id: "modalities", modalities: ["text", "image"] },
      { id: "nested-flag", modalities: { vision: true } },
      { id: "nested-input", modalities: { input: [null, "Image"] } },
      { id: "capability", capabilities: { vision: true } },
      { id: "flag", vision: true },
    ];
    let chatBody = "";
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [
              {
                id: "policy",
                architecture: { input_modalities: ["text", "image"] },
                context_length: 262136,
                max_output_tokens: 32768,
                reasoning: { default_enabled: true },
              },
              {
                id: "vllm-model",
                max_model_len: 196608,
                reasoning: true,
              },
              ...visionModels,
              {
                id: "text-only",
                input_modalities: ["text"],
                modalities: "image",
                capabilities: { vision: "true" },
                vision: false,
              },
              { id: "minimal-model" },
            ],
          });
        }
        if (url.pathname === "/v1/chat/completions") {
          chatBody = await request.text();
          return sseChatResponse("policy");
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push({ url: "", chatBodies: [], stop: () => server.stop(true) });
    const storageDir = await mkdtemp(
      join(tmpdir(), "pi-openai-compatible-env-"),
    );
    storageDirs.push(storageDir);
    const prevBase = process.env.OPENAI_COMPATIBLE_BASE_URL;
    const prevKey = process.env.OPENAI_COMPATIBLE_API_KEY;
    process.env.OPENAI_COMPATIBLE_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.OPENAI_COMPATIBLE_API_KEY = "proxy-secret";
    try {
      const runtime = new LocalPiModelsRuntime({ storageDir });
      const resolved = await resolvePiModelForAgent(
        "openai-compatible/policy",
        {},
        { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
      );
      expect(resolved.model.contextWindow).toBe(262136);
      expect(resolved.model.maxTokens).toBe(32768);
      expect(resolved.model.reasoning).toBe(true);
      expect(runtime.getModel("openai-compatible", "vllm-model")).toMatchObject(
        {
          contextWindow: 196608,
          maxTokens: 32000,
          reasoning: true,
        },
      );
      expect(
        runtime.getModel("openai-compatible", "minimal-model"),
      ).toMatchObject({
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 32000,
        reasoning: false,
      });

      const listed = await listLocalModels(storageDir, {
        modelsRuntime: runtime,
      });
      expect(listed).toContainEqual(
        expect.objectContaining({
          handle: "openai-compatible/policy",
          max_context_window: 262136,
          max_tokens: 32768,
        }),
      );

      const result = await runtime
        .streamSimple(
          resolved.model,
          {
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "hello" },
                  { type: "image", data: "AQID", mimeType: "image/png" },
                ],
                timestamp: Date.now(),
              },
            ],
          },
          { apiKey: resolved.apiKey, maxRetries: 0 },
        )
        .result();
      expect(result.stopReason).toBe("stop");
      expect(chatBody).toContain("data:image/png;base64,AQID");
      for (const { id } of visionModels) {
        expect(runtime.getModel("openai-compatible", id)?.input).toEqual([
          "text",
          "image",
        ]);
      }
      expect(runtime.getModel("openai-compatible", "text-only")?.input).toEqual(
        ["text"],
      );
      expect(authorizations).toContain("Bearer proxy-secret");
      expect(authorizations.every((h) => h === "Bearer proxy-secret")).toBe(
        true,
      );
    } finally {
      if (prevBase === undefined) delete process.env.OPENAI_COMPATIBLE_BASE_URL;
      else process.env.OPENAI_COMPATIBLE_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.OPENAI_COMPATIBLE_API_KEY;
      else process.env.OPENAI_COMPATIBLE_API_KEY = prevKey;
    }
  });

  test("env-configured keyless OpenAI-compatible omits auth and api-key-only never probes relative paths", async () => {
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        if (new URL(request.url).pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "keyless", context_length: 200000 }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push({ url: "", chatBodies: [], stop: () => server.stop(true) });
    const storageDir = await mkdtemp(
      join(tmpdir(), "pi-openai-compatible-keyless-env-"),
    );
    storageDirs.push(storageDir);
    const prevBase = process.env.OPENAI_COMPATIBLE_BASE_URL;
    const prevKey = process.env.OPENAI_COMPATIBLE_API_KEY;
    delete process.env.OPENAI_COMPATIBLE_BASE_URL;
    process.env.OPENAI_COMPATIBLE_API_KEY = "orphan-key";
    try {
      const requested: string[] = [];
      const recordingFetch = (async (input: string | URL | Request) => {
        requested.push(String(input));
        throw new Error("no endpoint");
      }) as unknown as typeof fetch;
      const idleRuntime = new LocalPiModelsRuntime({
        storageDir,
        fetchImpl: recordingFetch,
      });
      await idleRuntime.refreshAll();
      expect(requested).not.toContain("/v1/models");

      delete process.env.OPENAI_COMPATIBLE_API_KEY;
      process.env.OPENAI_COMPATIBLE_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
      const runtime = new LocalPiModelsRuntime({ storageDir });
      const resolved = await resolvePiModelForAgent(
        "openai-compatible/keyless",
        {},
        { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
      );
      expect(resolved.model.contextWindow).toBe(200000);
      expect(resolved.apiKey).toBeUndefined();
      expect(authorizations).toEqual([null]);
    } finally {
      if (prevBase === undefined) delete process.env.OPENAI_COMPATIBLE_BASE_URL;
      else process.env.OPENAI_COMPATIBLE_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.OPENAI_COMPATIBLE_API_KEY;
      else process.env.OPENAI_COMPATIBLE_API_KEY = prevKey;
    }
  });

  test("llama.cpp and LM Studio keep live runtime context above 128k while capping architectural maxima", async () => {
    const llamaServer = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/models") {
          return Response.json({
            data: [
              {
                id: "loaded-256k",
                status: { value: "loaded" },
                meta: { n_ctx: 262136 },
              },
              {
                id: "train-only-256k",
                status: { value: "unloaded" },
                meta: { n_ctx_train: 262144 },
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const lmStudioServer = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/v0/models") {
          return Response.json({
            data: [
              {
                id: "loaded-lms",
                type: "llm",
                state: "loaded",
                loaded_context_length: 262144,
                max_context_length: 262144,
              },
              {
                id: "unloaded-lms",
                type: "llm",
                state: "not-loaded",
                loaded_context_length: 262144,
                max_context_length: 262144,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(
      { url: "", chatBodies: [], stop: () => llamaServer.stop(true) },
      { url: "", chatBodies: [], stop: () => lmStudioServer.stop(true) },
    );
    const storageDir = await mkdtemp(join(tmpdir(), "pi-served-ctx-"));
    storageDirs.push(storageDir);
    await createOrUpdateLocalProvider({
      providerType: "llama_cpp",
      providerName: "llama-cpp",
      apiKey: "not-needed",
      baseURL: `http://127.0.0.1:${llamaServer.port}/v1`,
      storageDir,
    });
    await createOrUpdateLocalProvider({
      providerType: "lmstudio_openai",
      providerName: "lmstudio",
      apiKey: "not-needed",
      baseURL: `http://127.0.0.1:${lmStudioServer.port}/v1`,
      storageDir,
    });
    const runtime = new LocalPiModelsRuntime({ storageDir });
    await runtime.refresh("llama-cpp");
    await runtime.refresh("lmstudio");

    expect(runtime.getModel("llama-cpp", "loaded-256k")?.contextWindow).toBe(
      262136,
    );
    expect(
      runtime.getModel("llama-cpp", "train-only-256k")?.contextWindow,
    ).toBe(128000);
    expect(runtime.getModel("lmstudio", "loaded-lms")?.contextWindow).toBe(
      262144,
    );
    expect(runtime.getModel("lmstudio", "unloaded-lms")?.contextWindow).toBe(
      128000,
    );
  });

  test("empty OPENAI_COMPATIBLE_API_KEY falls back to not-needed and whitespace base URLs do not mask defaults", async () => {
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        const path = new URL(request.url).pathname;
        if (path === "/v1/models") {
          return Response.json({
            data: [{ id: "empty-key-model", context_length: 196608 }],
          });
        }
        if (path === "/v1/chat/completions") {
          return sseChatResponse("empty-key-model");
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push({ url: "", chatBodies: [], stop: () => server.stop(true) });
    const storageDir = await mkdtemp(
      join(tmpdir(), "pi-openai-compatible-empty-env-"),
    );
    storageDirs.push(storageDir);
    const savedEnv = {
      OPENAI_COMPATIBLE_BASE_URL: process.env.OPENAI_COMPATIBLE_BASE_URL,
      OPENAI_COMPATIBLE_API_KEY: process.env.OPENAI_COMPATIBLE_API_KEY,
      OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
      OLLAMA_LOCAL_API_KEY: process.env.OLLAMA_LOCAL_API_KEY,
    };
    try {
      process.env.OPENAI_COMPATIBLE_BASE_URL = "   ";
      process.env.OPENAI_COMPATIBLE_API_KEY = "";
      process.env.OLLAMA_BASE_URL = "   ";
      delete process.env.OLLAMA_LOCAL_API_KEY;

      expect(getPiProviderSpec("openai-compatible").envConfigured?.()).toBe(
        false,
      );
      expect(getPiProviderSpec("ollama").envConfigured?.()).toBe(false);
      expect(getPiProviderSpec("ollama").baseUrlEnv?.()).toBeUndefined();

      const requestedUrls: string[] = [];
      const recordingFetch = (async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        throw new Error("no endpoint");
      }) as unknown as typeof fetch;
      const fallbackRuntime = new LocalPiModelsRuntime({
        storageDir,
        fetchImpl: recordingFetch,
      });
      await expect(fallbackRuntime.refresh("ollama")).rejects.toThrow();
      expect(requestedUrls).toContain("http://localhost:11434/api/tags");

      process.env.OPENAI_COMPATIBLE_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
      process.env.OPENAI_COMPATIBLE_API_KEY = "";
      const runtime = new LocalPiModelsRuntime({ storageDir });
      const auth = await runtime.getAuth("openai-compatible");
      expect(auth?.auth).toEqual({
        apiKey: "not-needed",
        headers: { Authorization: null },
      });

      const resolved = await resolvePiModelForAgent(
        "openai-compatible/empty-key-model",
        {},
        { localProviderAuthStorageDir: storageDir, modelsRuntime: runtime },
      );
      expect(resolved.apiKey).toBeUndefined();
      const result = await runtime
        .streamSimple(
          resolved.model,
          {
            messages: [
              { role: "user", content: "hello", timestamp: Date.now() },
            ],
          },
          { apiKey: resolved.apiKey, maxRetries: 0 },
        )
        .result();
      expect(result.stopReason).toBe("stop");
      expect(authorizations).toEqual([null, null]);
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("non-finite and non-positive context lengths in provider metadata are ignored", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "pi-invalid-ctx-"));
    storageDirs.push(storageDir);
    await createOrUpdateLocalProvider({
      providerType: "openai-compatible",
      providerName: "openai-compatible",
      apiKey: "not-needed",
      baseURL: "http://compat.invalid/v1",
      storageDir,
    });
    await createOrUpdateLocalProvider({
      providerType: "llama_cpp",
      providerName: "llama-cpp",
      apiKey: "not-needed",
      baseURL: "http://llama-native.invalid/v1",
      storageDir,
    });
    await createOrUpdateLocalProvider({
      providerType: "lmstudio_openai",
      providerName: "lmstudio",
      apiKey: "not-needed",
      baseURL: "http://lmstudio.invalid/v1",
      storageDir,
    });

    const jsonResponse = (payload: unknown): Response =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => payload,
      }) as Response;

    const metadataFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === "compat.invalid" && url.pathname === "/v1/models") {
        return jsonResponse({
          data: [
            {
              id: "bad-compat",
              context_length: Number.POSITIVE_INFINITY,
              max_model_len: Number.NaN,
              max_context_length: 0,
              context_window: -1024,
              max_output_tokens: Number.POSITIVE_INFINITY,
              max_completion_tokens: -1,
            },
            {
              id: "fallback-compat",
              context_length: Number.POSITIVE_INFINITY,
              max_model_len: 196608,
              max_output_tokens: Number.NaN,
              max_completion_tokens: 16384,
            },
          ],
        });
      }
      if (
        url.hostname === "llama-native.invalid" &&
        url.pathname === "/models"
      ) {
        return jsonResponse({
          data: [
            {
              id: "llama-inf",
              status: { value: "loaded" },
              meta: {
                n_ctx: Number.POSITIVE_INFINITY,
                n_ctx_train: Number.NaN,
              },
            },
            {
              id: "llama-nonpos",
              status: { value: "loaded" },
              meta: { n_ctx: 0, n_ctx_train: -4096 },
            },
          ],
        });
      }
      if (
        url.hostname === "llama-props.invalid" &&
        url.pathname === "/v1/models"
      ) {
        return jsonResponse({ data: [{ id: "llama-props-inf" }] });
      }
      if (url.hostname === "llama-props.invalid" && url.pathname === "/props") {
        return jsonResponse({
          default_generation_settings: { n_ctx: Number.POSITIVE_INFINITY },
        });
      }
      if (
        url.hostname === "lmstudio.invalid" &&
        url.pathname === "/api/v0/models"
      ) {
        return jsonResponse({
          data: [
            {
              id: "lms-inf",
              type: "llm",
              state: "loaded",
              loaded_context_length: Number.POSITIVE_INFINITY,
              max_context_length: Number.NaN,
            },
            {
              id: "lms-fallback",
              type: "llm",
              state: "loaded",
              loaded_context_length: -100,
              max_context_length: 65536,
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runtime = new LocalPiModelsRuntime({
      storageDir,
      fetchImpl: metadataFetch,
    });
    await runtime.refresh("openai-compatible");
    await runtime.refresh("llama-cpp");
    await runtime.refresh("lmstudio");

    expect(runtime.getModel("openai-compatible", "bad-compat")).toMatchObject({
      contextWindow: 128000,
      maxTokens: 32000,
    });
    expect(
      runtime.getModel("openai-compatible", "fallback-compat"),
    ).toMatchObject({ contextWindow: 196608, maxTokens: 16384 });
    expect(runtime.getModel("llama-cpp", "llama-inf")).toMatchObject({
      contextWindow: 128000,
      maxTokens: 128000,
    });
    expect(runtime.getModel("llama-cpp", "llama-nonpos")).toMatchObject({
      contextWindow: 128000,
      maxTokens: 128000,
    });
    expect(runtime.getModel("lmstudio", "lms-inf")).toMatchObject({
      contextWindow: 128000,
      maxTokens: 32000,
    });
    expect(runtime.getModel("lmstudio", "lms-fallback")).toMatchObject({
      contextWindow: 65536,
      maxTokens: 32000,
    });

    await createOrUpdateLocalProvider({
      providerType: "llama_cpp",
      providerName: "llama-cpp",
      apiKey: "not-needed",
      baseURL: "http://llama-props.invalid/v1",
      storageDir,
    });
    await runtime.refresh("llama-cpp");
    expect(runtime.getModel("llama-cpp", "llama-props-inf")).toMatchObject({
      contextWindow: 128000,
      maxTokens: 128000,
    });
  });
});
