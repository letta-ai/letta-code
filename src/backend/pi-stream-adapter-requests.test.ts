import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { resolvePiRequestHeaders } from "@/backend/dev/pi-request-headers";
import { PiStreamAdapter } from "@/backend/dev/pi-stream-adapter";
import { summarizeLocalMessagesAll } from "@/backend/local/compaction";
import type { LocalMessage } from "@/backend/local/local-message";
import { createOrUpdateLocalProvider } from "@/backend/local/local-provider-auth-store";

let storageDir: string;
let server: Bun.Server<undefined>;
const requests: { headers: Headers; text: unknown }[] = [];
beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "pi-requests-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const bytes = Buffer.from(await request.arrayBuffer());
      const body =
        request.headers.get("content-encoding") === "zstd"
          ? zstdDecompressSync(bytes)
          : bytes;
      requests.push({
        headers: request.headers,
        text: JSON.parse(body.toString()).text,
      });
      return Response.json(
        { error: { message: "request captured" } },
        { status: 400 },
      );
    },
  });
  const account = btoa(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "test" },
    }),
  );
  await createOrUpdateLocalProvider({
    storageDir,
    baseURL: server.url.href,
    providerName: "openai-codex",
    providerType: "chatgpt_oauth",
    apiKey: JSON.stringify({
      access_token: `header.${account}.signature`,
      expires_at: Date.now() + 3_600_000,
    }),
  });
  await createOrUpdateLocalProvider({
    storageDir,
    baseURL: server.url.href,
    providerName: "opencode-go",
    providerType: "opencode-go",
    apiKey: "test",
  });
});
afterAll(async () => {
  await server.stop(true);
  await rm(storageDir, { recursive: true, force: true });
});

test("preserves configured session headers and sets the Letta request kind", () => {
  expect(
    resolvePiRequestHeaders({
      configuredHeaders: {
        "x-opencode-session": "configured",
        "x-letta-request-kind": "turn",
      },
      requestKind: "compaction",
    }),
  ).toEqual({
    "x-opencode-session": "configured",
    "x-letta-request-kind": "compaction",
  });
});

test.each([
  ["turn", "opencode-go/gpt-5.6-luna"],
  ["compaction", "opencode-go/gpt-5.6-luna"],
  ["turn", "openai-codex/gpt-5.6-sol"],
] as const)(
  "%s sends the configured request through %s",
  async (kind, model) => {
    requests.length = 0;
    const agent = {
      id: "agent-test",
      name: "test",
      tags: [],
      system: "Reply briefly.",
      model,
      model_settings: {
        verbosity: "high",
        sampling_params: { text: { format: { type: "text" } } },
      },
    };
    const conversationId = "conversation-test";
    const messages: LocalMessage[] = [
      { role: "user", id: "user-test", content: "Hello", timestamp: 1 },
    ];
    const run = async () => {
      if (kind === "compaction") {
        await summarizeLocalMessagesAll({
          agent,
          conversationId,
          messages,
          localProviderAuthStorageDir: storageDir,
        });
        return;
      }
      const adapter = new PiStreamAdapter({
        localProviderAuthStorageDir: storageDir,
      });
      for await (const _ of adapter.stream({
        conversationId,
        agentId: agent.id,
        agent,
        uiMessages: messages,
        history: [],
        clientTools: [],
        clientSkills: [],
        body: { messages: [] },
      })) {
      }
    };
    await expect(run()).rejects.toThrow("request captured");
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request) throw new Error("No provider request");
    expect(request.headers.get("x-letta-request-kind")).toBe(kind);
    const openCode = model.startsWith("opencode-go/");
    expect(request.headers.get("x-opencode-session")).toBe(
      openCode ? conversationId : null,
    );
    if (kind === "turn") {
      expect(request.text).toEqual(
        openCode
          ? { format: { type: "text" }, verbosity: "high" }
          : { verbosity: "high" },
      );
    }
  },
);
