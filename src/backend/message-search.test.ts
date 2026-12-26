import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentCreateBody,
  ConversationCreateBody,
  ConversationMessageCreateBody,
} from "@/backend";
import { resolveLocalModel } from "@/backend/dev/pi-provider-registry";
import { LocalBackend } from "@/backend/local";
import { emptyLocalUsage } from "@/backend/local/local-message";
import {
  LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_LEGACY_SCHEMA_VERSION,
  LOCAL_TRANSCRIPT_PROVIDER_STACK,
} from "@/backend/local/local-transcript";
import { searchLocalTranscriptMessages } from "@/backend/local/transcript-search";
import { searchMessagesForBackend } from "@/backend/message-search";

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
  }
}

function createBody(
  text: string,
  agentId: string,
): ConversationMessageCreateBody {
  return {
    messages: [{ role: "user", content: text }],
    streaming: true,
    stream_tokens: true,
    include_pings: true,
    background: true,
    client_tools: [],
    client_skills: [],
    agent_id: agentId,
  } as unknown as ConversationMessageCreateBody;
}

async function writeLegacySearchTranscript(input: {
  storageDir: string;
  directory: string;
  conversationId: string;
  agentId?: string;
  hidden?: boolean;
  messages: unknown[];
}): Promise<void> {
  const conversationDir = join(
    input.storageDir,
    "conversations",
    input.directory,
  );
  await mkdir(conversationDir, { recursive: true });
  await writeFile(
    join(conversationDir, "conversation.json"),
    `${JSON.stringify({
      id: input.conversationId,
      agent_id: input.agentId ?? "agent-search",
      ...(input.hidden ? { hidden: true } : {}),
    })}\n`,
  );
  await writeFile(
    join(conversationDir, "manifest.json"),
    `${JSON.stringify({
      schema_version: LOCAL_TRANSCRIPT_LEGACY_SCHEMA_VERSION,
      message_format: LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
      provider_stack: LOCAL_TRANSCRIPT_PROVIDER_STACK,
      created_at: "2026-01-01T00:00:00.000Z",
    })}\n`,
  );
  await writeFile(
    join(conversationDir, "messages.jsonl"),
    `${input.messages.map((message) => JSON.stringify(message)).join("\n")}\n`,
  );
}

describe("message search backend routing", () => {
  test("searches durable local transcripts after compaction", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-message-search-"));
    try {
      const backend = new LocalBackend({
        storageDir,
        executionMode: "deterministic",
        complete: async (model) => ({
          role: "assistant",
          content: [
            {
              type: "text",
              text: "COMPACTED SUMMARY WITHOUT OLD NEEDLE",
            },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          responseId: "summary-response",
          usage: emptyLocalUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        }),
      });
      const agent = await backend.createAgent({
        name: "Compaction Search Agent",
        model: resolveLocalModel("openai"),
      } as AgentCreateBody);
      const conversation = await backend.createConversation({
        agent_id: agent.id,
      } as ConversationCreateBody);

      await drain(
        await backend.createConversationMessageStream(
          conversation.id,
          createBody("LOCAL_DURABLE_OLD_NEEDLE before compaction", agent.id),
        ),
      );
      await drain(
        await backend.createConversationMessageStream(
          conversation.id,
          createBody("LOCAL_DURABLE_KEEPER before compaction", agent.id),
        ),
      );

      await backend.compactConversationMessages(conversation.id, {
        agent_id: agent.id,
      } as never);

      const oldMessageResults = await searchMessagesForBackend(
        {
          query: "LOCAL_DURABLE_OLD_NEEDLE",
          agent_id: agent.id,
          conversation_id: conversation.id,
          search_mode: "fts",
          limit: 10,
        },
        backend,
      );
      expect(oldMessageResults.length).toBeGreaterThan(0);
      expect(JSON.stringify(oldMessageResults)).toContain(
        "LOCAL_DURABLE_OLD_NEEDLE",
      );

      const summaryResults = await searchMessagesForBackend(
        {
          query: "COMPACTED SUMMARY",
          agent_id: agent.id,
          conversation_id: conversation.id,
          search_mode: "fts",
          limit: 10,
        },
        backend,
      );
      expect(summaryResults.length).toBeGreaterThan(0);
      expect(JSON.stringify(summaryResults)).toContain("COMPACTED SUMMARY");
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("excludes hidden fork conversations from local search", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-message-search-"));
    try {
      const backend = new LocalBackend({
        storageDir,
        executionMode: "deterministic",
      });
      const agent = await backend.createAgent({
        name: "Hidden Fork Search Agent",
        model: "openai/gpt-test",
      } as AgentCreateBody);
      const conversation = await backend.createConversation({
        agent_id: agent.id,
      } as ConversationCreateBody);
      await drain(
        await backend.createConversationMessageStream(
          conversation.id,
          createBody("LOCAL_HIDDEN_FORK_NEEDLE", agent.id),
        ),
      );

      const forked = await backend.forkConversation(conversation.id, {
        agentId: agent.id,
        hidden: true,
      });

      const results = await searchMessagesForBackend(
        {
          query: "LOCAL_HIDDEN_FORK_NEEDLE",
          agent_id: agent.id,
          search_mode: "fts",
          limit: 20,
        },
        backend,
      );

      expect(results.length).toBeGreaterThan(0);
      expect(
        results.some((result) => result.conversation_id === forked.id),
      ).toBe(false);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("requires agent scope for default conversation local transcript search", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-message-search-"));
    try {
      const backend = new LocalBackend({
        storageDir,
        executionMode: "deterministic",
      });
      const agentA = await backend.createAgent({
        name: "Default Search Agent A",
        model: "openai/gpt-test",
      } as AgentCreateBody);
      const agentB = await backend.createAgent({
        name: "Default Search Agent B",
        model: "openai/gpt-test",
      } as AgentCreateBody);

      await drain(
        await backend.createConversationMessageStream(
          "default",
          createBody("LOCAL_DEFAULT_SCOPE_NEEDLE agent a", agentA.id),
        ),
      );
      await drain(
        await backend.createConversationMessageStream(
          "default",
          createBody("LOCAL_DEFAULT_SCOPE_NEEDLE agent b", agentB.id),
        ),
      );

      const unscopedDefaultResults = await searchMessagesForBackend(
        {
          query: "LOCAL_DEFAULT_SCOPE_NEEDLE",
          conversation_id: "default",
          search_mode: "fts",
          limit: 10,
        },
        backend,
      );
      expect(unscopedDefaultResults).toHaveLength(0);

      const scopedDefaultResults = await searchMessagesForBackend(
        {
          query: "LOCAL_DEFAULT_SCOPE_NEEDLE",
          agent_id: agentA.id,
          conversation_id: "default",
          search_mode: "fts",
          limit: 10,
        },
        backend,
      );
      expect(scopedDefaultResults.length).toBeGreaterThan(0);
      expect(
        scopedDefaultResults.every((result) => result.agent_id === agentA.id),
      ).toBe(true);
      expect(JSON.stringify(scopedDefaultResults)).toContain("agent a");
      expect(JSON.stringify(scopedDefaultResults)).not.toContain("agent b");
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("streams a large image-heavy transcript and finds text matches", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-message-search-"));
    try {
      const messages: unknown[] = [];
      for (let index = 0; index < 40; index += 1) {
        const timestamp = Date.UTC(2026, 0, 1, 0, index);
        const text =
          index === 7
            ? "LARGE_NEEDLE once"
            : index === 23
              ? "LARGE_NEEDLE twice LARGE_NEEDLE"
              : `filler message ${index}`;
        messages.push(
          { id: `user-${index}`, role: "user", content: text, timestamp },
          {
            id: `result-${index}`,
            role: "toolResult",
            toolCallId: `call-${index}`,
            toolName: "ViewImage",
            content: [
              { type: "text", text: `screenshot ${index}` },
              {
                type: "image",
                mimeType: "image/png",
                data: "A".repeat(1024 * 1024),
              },
            ],
            isError: false,
            timestamp: timestamp + 1,
          },
        );
      }
      await writeLegacySearchTranscript({
        storageDir,
        directory: "large",
        conversationId: "conv-large",
        messages,
      });

      const results = await searchLocalTranscriptMessages(storageDir, {
        query: "large_needle",
        limit: 10,
      });
      expect(results.map((result) => result.message_id)).toEqual([
        "user-23",
        "user-7",
      ]);
      expect(results.map((result) => result.conversation_id)).toEqual([
        "conv-large",
        "conv-large",
      ]);
      expect(
        (
          await searchLocalTranscriptMessages(storageDir, {
            query: '"screenshot 31"',
          })
        ).map((result) => result.message_id),
      ).toEqual(["result-31"]);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });
});
