import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIBackend } from "@/backend/backend";
import { LocalStore } from "@/backend/local/local-store";
import { settingsManager } from "@/settings-manager";
import { DISPATCH_CONVERSATION_TAG } from "@/utils/subagent-launch-marker";
import type { SubagentConfig } from ".";
import { forkParentConversation } from "./fork-conversation";

beforeEach(async () => {
  await settingsManager.reset();
  await settingsManager.initialize();
});
afterEach(() => mock.restore());

async function forkRequestFor(config: Partial<SubagentConfig>) {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ id: "conv-fork" }),
  );
  await forkParentConversation(
    {
      backend: new APIBackend(),
      parentAgentId: "agent-1",
      parentConversationId: "conv-parent",
      config: config as SubagentConfig,
      reasoningEffort: undefined,
    },
    {
      resolveModelOverride: async () => null,
      inheritToolset: async () => undefined,
    },
  );
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url: new URL(url), body: JSON.parse(String(init.body)) };
}

test("forked subagent conversations are created as hidden subagents", async () => {
  const { url, body } = await forkRequestFor({});
  expect(url.pathname).toBe("/v1/conversations/conv-parent/fork");
  expect(url.searchParams.get("hidden")).toBe("true");
  expect(body).toEqual({ is_subagent: true });
});

test("dispatch worker forks keep their tag and are marked as subagents", async () => {
  const { body } = await forkRequestFor({ dispatchWorker: true });
  expect(body).toEqual({
    tags: [DISPATCH_CONVERSATION_TAG],
    is_subagent: true,
  });
});

test("local store records subagent forks", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "letta-fork-subagent-"));
  try {
    const agentId = "agent-local-fork";
    const store = new LocalStore(agentId, { storageDir });
    const source = store.createConversation({ agent_id: agentId });

    const subagentFork = store.forkConversation(source.id, {
      hidden: true,
      isSubagent: true,
    });
    const plainFork = store.forkConversation(source.id);

    expect(store.retrieveConversation(subagentFork.id)).toMatchObject({
      hidden: true,
      is_subagent: true,
    });
    expect(store.retrieveConversation(plainFork.id)).not.toHaveProperty(
      "is_subagent",
    );
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
});
