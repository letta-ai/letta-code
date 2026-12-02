import { expect, test } from "bun:test";
import { models } from "@/agent/model-catalog";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import {
  catalogHasDistinctMaxTier,
  formatReasoningEffortTag,
} from "./reasoning-effort-label";

setupRuntimeModelCatalogFixture();

test("labels xhigh as max only when the model has no distinct max tier", () => {
  expect(formatReasoningEffortTag("xhigh", false)).toBe("max");
  expect(formatReasoningEffortTag("xhigh", true)).toBe("xhigh");
  expect(formatReasoningEffortTag("xhigh")).toBe("xhigh");
  expect(formatReasoningEffortTag("max", true)).toBe("max");
  expect(formatReasoningEffortTag("high", false)).toBe("high");
});

test("recognizes a distinct max tier by either catalog display label", () => {
  models.push({
    id: "test-model-max",
    handle: "provider/test-model",
    label: "Test Model",
    shortLabel: "Test",
    description: "Test model with a distinct max tier",
    updateArgs: { reasoning_effort: "max" },
  });
  expect(catalogHasDistinctMaxTier({ modelLabel: "Test Model" })).toBe(true);
  expect(catalogHasDistinctMaxTier({ modelLabel: "Test" })).toBe(true);
  expect(catalogHasDistinctMaxTier({ modelLabel: "Unknown" })).toBe(false);
});
