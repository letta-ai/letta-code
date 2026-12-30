import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Letta } from "@letta-ai/letta-client";
import { createAgent } from "@/agent/create";
import { createLocalEphemeralConversation } from "@/agent/ephemeral-conversation";
import { SUBAGENT_REASONING_EFFORT_ENV } from "@/agent/subagents/reasoning-effort";
import { composeSubagentChildEnv } from "@/agent/subagents/subagent-launcher";
import { getPrimaryAgentModelHandle } from "@/agent/subagents/subagent-model";
import { __testSetBackend, APIBackend, getBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { type Settings, settingsManager } from "@/settings-manager";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { openHeadlessConversation } from "./headless-startup-backend";

setupRuntimeModelCatalogFixture();

test("new headless conversations inherit the agent model unless overridden, and resumes only retrieve", async () => {
  const requests: Request[] = [];
  const client = new Letta({
    apiKey: "fixture-key",
    baseURL: "https://example.invalid",
    fetch: async (input, init) => {
      requests.push(
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init),
      );
      return Response.json({ id: "conv-test" });
    },
  });
  const backend = new APIBackend({ getClient: async () => client });
  const options = {
    backend,
    startupBackend: backend,
    agentId: "agent-test",
    forceNewConversation: true,
    hideNewConversation: false,
    isSubagent: false,
  };
  await openHeadlessConversation(options);
  await openHeadlessConversation({
    ...options,
    conversationModel: { model: "openai/gpt-4.1", context_window_limit: 32000 },
  });
  await openHeadlessConversation({
    ...options,
    forceNewConversation: false,
    specifiedConversationId: "conv-test",
  });

  expect(requests.map((request) => request.method)).toEqual([
    "POST",
    "POST",
    "GET",
  ]);
  expect(await requests[0]?.json()).toEqual({ model: "inherit" });
  expect(await requests[1]?.json()).toEqual({
    model: "openai/gpt-4.1",
    context_window_limit: 32000,
  });
});

test("opens a newly created ephemeral subagent without updating model settings", async () => {
  const backend = new APIBackend();
  const retrieveConversation = spyOn(
    backend,
    "retrieveConversation",
  ).mockRejectedValue(new Error("Unexpected conversation lookup"));
  const updateConversation = spyOn(
    backend,
    "updateConversation",
  ).mockRejectedValue(new Error("Unexpected conversation update"));
  const previousEffort = process.env[SUBAGENT_REASONING_EFFORT_ENV];
  process.env[SUBAGENT_REASONING_EFFORT_ENV] = "xhigh";
  try {
    const opened = await openHeadlessConversation({
      backend,
      startupBackend: backend,
      agentId: "conv-child",
      ephemeralConversationId: "conv-child",
      forceNewConversation: false,
      hideNewConversation: false,
      isSubagent: true,
    });
    expect(opened).toEqual({ id: "conv-child", reason: "new" });
    expect(retrieveConversation).not.toHaveBeenCalled();
    expect(updateConversation).not.toHaveBeenCalled();
  } finally {
    if (previousEffort === undefined) {
      delete process.env[SUBAGENT_REASONING_EFFORT_ENV];
    } else {
      process.env[SUBAGENT_REASONING_EFFORT_ENV] = previousEffort;
    }
  }
});

test("creates a fresh API subagent with inherited limits in the initial request", async () => {
  const originalBackend = getBackend();
  const model = "example/custom-worker";
  const requests: Request[] = [];
  const client = new Letta({
    apiKey: "fixture-key",
    baseURL: "https://example.invalid",
    fetch: async (input, init) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init);
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/agent-parent")) {
        return Response.json({
          id: "agent-parent",
          model,
          model_settings: { max_output_tokens: 6_001 },
        });
      }
      if (path.endsWith("/conv-parent")) {
        return Response.json({ context_window_limit: 61_000 });
      }
      if (path.replace(/\/$/, "") === "/v1/models") {
        return Response.json([{ handle: model, context_window: 128_000 }]);
      }
      return Response.json({ id: "agent-child", model, tags: [] });
    },
  });
  const settings = spyOn(settingsManager, "getSettings").mockReturnValue({
    env: {},
  } as Settings);
  __testSetBackend(new APIBackend({ getClient: async () => client }));
  try {
    const { modelLimits } = await getPrimaryAgentModelHandle({
      agentId: "agent-parent",
      conversationId: "conv-parent",
    });
    await createAgent({
      model,
      isSubagent: true,
      subagentEnv: composeSubagentChildEnv({
        parentProcessEnv: {},
        parentAgentId: "agent-parent",
        parentConversationId: "conv-parent",
        parentModelLimits: modelLimits,
        launchProfile: undefined,
        inheritedPrimaryRoot: null,
      }),
      systemPromptCustom: "Worker",
      baseTools: [],
    });
    const creation = requests.find((request) => request.method === "POST");
    expect(await creation?.json()).toMatchObject({
      model,
      context_window_limit: 61_000,
      model_settings: { max_output_tokens: 6_001 },
    });
    expect(
      requests.map((request) => [
        request.method,
        new URL(request.url).pathname,
      ]),
    ).toEqual([
      ["GET", "/v1/agents/agent-parent"],
      ["GET", "/v1/conversations/conv-parent"],
      ["POST", "/v1/agents/"],
      ["GET", "/v1/agents/agent-child"],
    ]);
  } finally {
    __testSetBackend(originalBackend);
    settings.mockRestore();
  }
});

test("persists fresh local subagent limits with child overrides and same-model inheritance", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "subagent-model-limits-"));
  const originalBackend = getBackend();
  const backend = new LocalBackend({ storageDir, memfsEnabled: false });
  __testSetBackend(backend);
  try {
    const model = "openai/gpt-5.6-luna";
    const parent = await backend.createAgent({ model, max_tokens: 6_001 });
    const conversation = await backend.createConversation({
      agent_id: parent.id,
      context_window_limit: 61_000,
    });
    const { modelLimits } = await getPrimaryAgentModelHandle({
      agentId: parent.id,
      conversationId: conversation.id,
    });
    const env = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: parent.id,
      parentConversationId: conversation.id,
      parentModelLimits: modelLimits,
      launchProfile: undefined,
      inheritedPrimaryRoot: null,
    });
    const options = { model, systemPromptCustom: "Worker" };
    const { conversationId } = await createLocalEphemeralConversation(
      options,
      env,
    );
    const child = await createAgent({
      ...options,
      isSubagent: true,
      subagentEnv: env,
      baseTools: [],
      updateArgs: { context_window: 42_000, max_output_tokens: 4_001 },
    });
    const differentModel = await createAgent({
      ...options,
      model: "openai/gpt-4.1-mini",
      isSubagent: true,
      subagentEnv: env,
      baseTools: [],
    });

    const reloaded = new LocalBackend({ storageDir, memfsEnabled: false });
    expect(await reloaded.retrieveConversation(conversationId)).toMatchObject({
      context_window_limit: 61_000,
      model_settings: { max_tokens: 6_001 },
    });
    expect(await reloaded.retrieveAgent(child.agent.id)).toMatchObject({
      model_settings: { context_window_limit: 42_000, max_tokens: 4_001 },
    });
    const different = await reloaded.retrieveAgent(differentModel.agent.id);
    expect(different.llm_config?.context_window).not.toBe(61_000);
    expect(different.llm_config?.max_tokens).not.toBe(6_001);
  } finally {
    __testSetBackend(originalBackend);
    rmSync(storageDir, { recursive: true, force: true });
  }
});
