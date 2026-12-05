import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiStreamAdapter } from "@/backend/dev/pi-stream-adapter";
import type {
  ProviderStreamEvent,
  ProviderTurnInput,
} from "@/backend/dev/provider-turn-executor";

async function collectEvents(
  events: AsyncIterable<ProviderStreamEvent>,
): Promise<ProviderStreamEvent[]> {
  const collected: ProviderStreamEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

async function closeServer(
  server: ReturnType<typeof createServer>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function input(): ProviderTurnInput {
  return {
    conversationId: "local-conv-1",
    agentId: "agent-local-1",
    agent: {
      id: "agent-local-1",
      name: "Local",
      description: null,
      system: "system",
      tags: [],
      model: "bedrock/us.anthropic.claude-sonnet-4-6",
      model_settings: { provider_type: "bedrock" },
    },
    body: { messages: [] } as never,
    history: [],
    uiMessages: [
      { id: "ui-msg-1", role: "user", content: "hello", timestamp: Date.now() },
    ],
    clientTools: [],
    clientSkills: [],
  };
}

describe("PiStreamAdapter local endpoint payloads", () => {
  for (const failure of [
    "load",
    "post-load status",
    "post-load missing model",
  ] as const) {
    test(`fails closed when selected-model ${failure} fails`, async () => {
      let chatRequests = 0;
      let psRequests = 0;
      const server = createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/api/tags") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ models: [{ name: "deepseek-r1:8b" }] }));
          return;
        }
        if (req.method === "GET" && req.url === "/api/ps") {
          psRequests += 1;
          if (failure === "post-load status" && psRequests > 1) {
            res.writeHead(503);
            res.end("status unavailable");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ models: [] }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/generate") {
          if (failure === "load") {
            res.writeHead(503);
            res.end("load failed");
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ done: true }));
          }
          return;
        }
        if (req.method === "POST" && req.url === "/api/show") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              capabilities: ["completion"],
              model_info: {
                "general.architecture": "llama",
                "llama.context_length": 128000,
              },
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          chatRequests += 1;
        }
        res.writeHead(404);
        res.end();
      });

      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected tcp server address");
      }
      const previousOllamaBaseUrl = process.env.OLLAMA_BASE_URL;
      process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
      const storageDir = await mkdtemp(
        join(tmpdir(), "pi-stream-ollama-fail-"),
      );

      try {
        const baseInput = input();
        await expect(
          collectEvents(
            new PiStreamAdapter({
              localProviderAuthStorageDir: storageDir,
            }).stream({
              ...baseInput,
              agent: {
                ...baseInput.agent,
                model: "ollama/deepseek-r1:8b",
                model_settings: {
                  provider_type: "ollama",
                  context_window_limit: 128000,
                },
              },
            }),
          ),
        ).rejects.toThrow(/Refusing to send the prompt/i);
        expect(chatRequests).toBe(0);
      } finally {
        if (previousOllamaBaseUrl === undefined) {
          delete process.env.OLLAMA_BASE_URL;
        } else {
          process.env.OLLAMA_BASE_URL = previousOllamaBaseUrl;
        }
        await rm(storageDir, { recursive: true, force: true });
        await closeServer(server);
      }
    });
  }
});
