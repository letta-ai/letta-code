import { expect, test } from "bun:test";
import { sessionModelVariants } from "@/cli/app/session-model-selection";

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
