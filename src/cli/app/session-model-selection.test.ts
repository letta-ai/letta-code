import { expect, mock, test } from "bun:test";
import {
  loadSessionModelContext,
  projectModelPicker,
  sessionModelVariants,
} from "@/cli/app/session-model-selection";
import type { Snapshot } from "@/cli/app/terminal-snapshot";

test("scopes reasoning tiers to the selected BYOK row's context and service tier", () => {
  const handle = "openai/gpt-5";
  const model = { id: "gpt-5", handle, label: "GPT-5", description: "" };
  const standard = { context_window: 200_000, reasoning_effort: "low" };
  const wide = { context_window: 400_000, reasoning_effort: "low" };
  const fast = { ...standard, service_tier: "priority" };
  const entries = [
    { ...model, id: "low", updateArgs: standard },
    {
      ...model,
      id: "high",
      updateArgs: { ...standard, reasoning_effort: "high" },
    },
    { ...model, id: "wide", updateArgs: wide },
    { ...model, id: "fast", updateArgs: fast },
  ];
  const selected = {
    ...model,
    handle: "team-openai/gpt-5",
    registryHandle: handle,
    updateArgs: standard,
  };
  expect(sessionModelVariants(entries, selected).map(({ id }) => id)).toEqual([
    "low",
    "high",
  ]);
  expect(
    sessionModelVariants(entries, { ...selected, updateArgs: wide }),
  ).toEqual([entries[2]]);
  expect(
    sessionModelVariants(entries, { ...selected, updateArgs: fast }),
  ).toEqual([entries[3]]);
});

test("loads named conversation settings alongside the agent and marks the active tier", async () => {
  const agentResult = Promise.withResolvers();
  const conversationResult = Promise.withResolvers();
  const retrieveAgent = mock(() => agentResult.promise);
  const retrieveConversation = mock(() => conversationResult.promise);
  const management = {
    agents: { retrieve: retrieveAgent },
    conversations: { retrieve: retrieveConversation },
  } as unknown as Parameters<typeof loadSessionModelContext>[1];
  const model = "google_ai/example";
  const context = loadSessionModelContext(
    { agentId: "agent", conversationId: "conversation", model },
    management,
  );
  expect(retrieveAgent).toHaveBeenCalledWith("agent");
  expect(retrieveConversation).toHaveBeenCalledWith("conversation");
  conversationResult.resolve({
    model,
    context_window_limit: 200_000,
    model_settings: { thinking_config: { thinking_level: "MEDIUM" } },
  });
  agentResult.resolve({
    name: "Agent",
    model,
    model_settings: { thinking_config: { thinking_level: "LOW" } },
  });
  const state = { model, ...(await context) } as Snapshot;
  const entry = { id: "example-medium", handle: model, label: "Example" };
  const entries = [
    {
      ...entry,
      id: "wide-medium",
      updateArgs: { reasoning_effort: "medium", context_window: 400_000 },
    },
    {
      ...entry,
      id: "narrow-low",
      updateArgs: { reasoning_effort: "low", context_window: 200_000 },
    },
    {
      ...entry,
      updateArgs: { reasoning_effort: "medium", context_window: 200_000 },
    },
  ];
  expect(state.modelEffort).toBe("medium");
  expect(projectModelPicker({ entries }, state).modelEntry?.id).toBe(entry.id);
  expect(retrieveAgent).toHaveBeenCalledTimes(1);
  expect(retrieveConversation).toHaveBeenCalledTimes(1);
});
