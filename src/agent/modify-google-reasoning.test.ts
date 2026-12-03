import { expect, test } from "bun:test";
import { buildModelSettings } from "./modify";

test.each([
  ["google_ai/gemini-test", "google_ai", "xhigh"],
  ["google_vertex/gemini-test", "google_vertex", "low"],
  ["lc-gemini/gemini-test", "google_ai", "high"],
])("sends the reasoning effort for %s", (handle, provider, effort) => {
  expect(
    buildModelSettings(handle, { reasoning_effort: effort }),
  ).toMatchObject({
    provider_type: provider,
    reasoning: { reasoning_effort: effort },
    thinking_config: { thinking_level: effort.toUpperCase() },
  });
});

test("preserves Gemini thinking budget and temperature", () => {
  expect(
    buildModelSettings("google_ai/gemini-2.5-pro", {
      thinking_budget: 2048,
      temperature: 0.5,
    }),
  ).toEqual({
    provider_type: "google_ai",
    parallel_tool_calls: true,
    thinking_config: { thinking_budget: 2048 },
    temperature: 0.5,
  });
});
