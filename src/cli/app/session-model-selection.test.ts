import { expect, mock, test } from "bun:test";
import type { LettaCodeModelEntry } from "@letta-ai/letta-agent-sdk";
import {
  applySessionModelSelection,
  loadSessionModelContext,
  projectModelPicker,
  sessionDisplayEffort,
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
  type Management = NonNullable<Parameters<typeof loadSessionModelContext>[1]>;
  const agentResult =
    Promise.withResolvers<
      Awaited<ReturnType<Management["agents"]["retrieve"]>>
    >();
  const conversationResult =
    Promise.withResolvers<
      Awaited<ReturnType<Management["conversations"]["retrieve"]>>
    >();
  const retrieveAgent = mock(() => agentResult.promise);
  const retrieveConversation = mock(() => conversationResult.promise);
  const management = {
    agents: { retrieve: retrieveAgent },
    conversations: { retrieve: retrieveConversation },
  };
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

function tiers(handle: string, label: string, efforts: string[]) {
  return efforts.map(
    (effort): LettaCodeModelEntry => ({
      id: `${handle}-${effort}`,
      handle,
      label: `${label} (${effort})`,
      description: "",
      updateArgs: { reasoning_effort: effort },
    }),
  );
}

async function selectXhigh(entries: LettaCodeModelEntry[], confirmed: string) {
  const entry = entries.find(
    (candidate) => candidate.updateArgs?.reasoning_effort === "xhigh",
  );
  if (!entry) throw new Error("Missing xhigh tier");
  const session = {
    updateModel: async () => ({
      modelId: entry.id,
      modelHandle: entry.handle,
      modelSettings: { reasoning: { reasoning_effort: confirmed } },
    }),
  };
  const patch = await applySessionModelSelection(
    session,
    { entry, handle: entry.handle },
    { model: entry.handle } as Snapshot,
    async () => ({ entries }),
  );
  if (!patch) throw new Error("Missing selection result");
  return { ...patch, footer: sessionDisplayEffort(patch) };
}

test("xhigh is shown as max only when the model has no distinct max tier", async () => {
  const fourTier = tiers("google_ai/example", "Example", [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  expect(await selectXhigh(fourTier, "xhigh")).toMatchObject({
    modelEffort: "xhigh",
    modelHasDistinctMaxTier: false,
    footer: "max",
    commandOutput: "Model updated to Example (reasoning effort: max).",
  });
  expect(await selectXhigh(fourTier, "high")).toMatchObject({
    footer: "high",
    commandOutput:
      "Model updated to Example (reasoning effort: high). The server did not confirm max reasoning effort.",
  });

  const fiveTier = tiers("openai/example", "Example", [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  expect(await selectXhigh(fiveTier, "xhigh")).toMatchObject({
    modelEffort: "xhigh",
    modelHasDistinctMaxTier: true,
    footer: "xhigh",
    commandOutput: "Model updated to Example (reasoning effort: xhigh).",
  });
  expect(
    sessionDisplayEffort({ modelEffort: "max", modelHasDistinctMaxTier: true }),
  ).toBe("max");
  expect(sessionDisplayEffort({ modelEffort: "xhigh" })).toBe("xhigh");
});
