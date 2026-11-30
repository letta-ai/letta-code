import { expect, test } from "bun:test";
import { buildModelSettings } from "@/agent/modify";

test("Gemini effort tiers send the reasoning effort the server reads at inference", () => {
  for (const handle of [
    "google_ai/gemini-4-neon",
    "google_vertex/gemini-4-neon",
  ]) {
    for (const effort of ["low", "medium", "high", "xhigh"]) {
      expect(
        buildModelSettings(handle, { reasoning_effort: effort }),
      ).toMatchObject({
        provider_type: handle.split("/")[0],
        reasoning: { reasoning_effort: effort },
        thinking_config: { thinking_level: effort.toUpperCase() },
      });
    }
  }
});

test("Gemini thinking budgets do not claim a reasoning effort", () => {
  const settings = buildModelSettings("google_ai/gemini-2.5-pro", {
    thinking_budget: 2048,
  }) as Record<string, unknown>;
  expect(settings.thinking_config).toEqual({ thinking_budget: 2048 });
  expect(settings).not.toHaveProperty("reasoning");
});
