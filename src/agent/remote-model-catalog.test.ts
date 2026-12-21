import { expect, test } from "bun:test";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { toRuntimeCatalogModels } from "./remote-model-catalog";

setupRuntimeModelCatalogFixture();

test("local variants keep the model label and use Cloud preset reasoning descriptions", () => {
  const label = "qwen4:35b-a3b-q4_K_M";
  const variants = toRuntimeCatalogModels([
    {
      handle: `ollama/${label}`,
      label,
      reasoningLevels: [
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ],
    },
  ]);

  const expected = [
    ["none", "no"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["medium", "med"],
    ["high", "high"],
    ["xhigh", "extra-high"],
    ["max", "max"],
  ] as const;
  expect(variants).toHaveLength(expected.length);
  for (const [index, [effort, name]] of expected.entries()) {
    expect(variants[index]).toMatchObject({
      id: `${label}-${effort}`,
      label,
      description: `${label} (${name} reasoning) via ollama`,
    });
  }
});

test("local models without reasoning choices keep an empty description", () => {
  const models = toRuntimeCatalogModels([
    { handle: "ollama/basic", label: "Basic", reasoningLevels: ["off"] },
    { handle: "ollama/plain", label: "Plain" },
  ]);
  expect(models.map((model) => model.description)).toEqual(["", ""]);
});
