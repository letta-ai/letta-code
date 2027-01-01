import { expect, test } from "bun:test";
import type { ModelListItem } from "@cursor/sdk";
import { resolveCursorReasoningParams } from "./cursor-reasoning-param";

const catalog: ModelListItem[] = [
  {
    id: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    aliases: ["sonnet-4.6", "sonnet-latest"],
    parameters: [
      {
        id: "effort",
        values: [{ value: "low" }, { value: "medium" }, { value: "high" }],
      },
    ],
  },
  {
    id: "gpt-5.4",
    displayName: "GPT-5.4",
    parameters: [
      {
        id: "reasoning",
        values: [
          { value: "low" },
          { value: "medium" },
          { value: "high" },
          { value: "xhigh" },
        ],
      },
    ],
  },
  {
    id: "gpt-5.2",
    displayName: "GPT-5.2",
    parameters: [
      {
        id: "reasoning",
        values: [
          { value: "low" },
          { value: "medium" },
          { value: "high" },
          { value: "extra-high" },
        ],
      },
    ],
  },
  {
    id: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    parameters: [
      {
        id: "reasoning_effort",
        values: [{ value: "low" }, { value: "medium" }, { value: "high" }],
      },
    ],
  },
  {
    id: "future-model",
    displayName: "Future Model",
    parameters: [
      { id: "context", values: [{ value: "high" }] },
      {
        id: "depth",
        displayName: "Reasoning Effort",
        values: [{ value: "future-level" }],
      },
    ],
  },
  {
    id: "plain-model",
    displayName: "Plain Model",
    parameters: [
      {
        id: "context",
        values: [{ value: "200k" }],
      },
    ],
  },
];

test("resolves bare reasoning_effort to the model's parameter ID across effort, reasoning, and reasoning_effort", async () => {
  const listModels = async () => catalog;
  expect(
    await resolveCursorReasoningParams(
      "future-model",
      "future-level",
      listModels,
    ),
  ).toEqual([{ id: "depth", value: "future-level" }]);
  expect(
    await resolveCursorReasoningParams("claude-sonnet-4-6", "high", listModels),
  ).toEqual([{ id: "effort", value: "high" }]);
  expect(
    await resolveCursorReasoningParams("gpt-5.4", "high", listModels),
  ).toEqual([{ id: "reasoning", value: "high" }]);
  expect(
    await resolveCursorReasoningParams("gemini-2.5-pro", "medium", listModels),
  ).toEqual([{ id: "reasoning_effort", value: "medium" }]);
});

test("matches models by alias and maps xhigh <-> extra-high when supported", async () => {
  const listModels = async () => catalog;
  expect(
    await resolveCursorReasoningParams("sonnet-4.6", "high", listModels),
  ).toEqual([{ id: "effort", value: "high" }]);
  expect(
    await resolveCursorReasoningParams("gpt-5.2", "xhigh", listModels),
  ).toEqual([{ id: "reasoning", value: "extra-high" }]);
  expect(
    await resolveCursorReasoningParams("gpt-5.4", "extra-high", listModels),
  ).toEqual([{ id: "reasoning", value: "xhigh" }]);
});

test("keeps explicit key=value and undefined unchanged without listing models", async () => {
  let calls = 0;
  const listModels = async () => {
    calls++;
    return catalog;
  };
  expect(
    await resolveCursorReasoningParams("gpt-5.4", undefined, listModels),
  ).toBeUndefined();
  expect(
    await resolveCursorReasoningParams("gpt-5.4", "reasoning=high", listModels),
  ).toEqual([{ id: "reasoning", value: "high" }]);
  expect(calls).toBe(0);
});

test("falls back to effort on lookup error, unknown model, or model without reasoning parameter", async () => {
  expect(
    await resolveCursorReasoningParams("gpt-5.4", "high", async () => {
      throw new Error("network error");
    }),
  ).toEqual([{ id: "effort", value: "high" }]);
  expect(
    await resolveCursorReasoningParams("unknown-model", "high", async () => {
      return catalog;
    }),
  ).toEqual([{ id: "effort", value: "high" }]);
  expect(
    await resolveCursorReasoningParams("plain-model", "high", async () => {
      return catalog;
    }),
  ).toEqual([{ id: "effort", value: "high" }]);
});

test("rejects unsupported reasoning levels when the catalog enumerates choices", async () => {
  await expect(
    resolveCursorReasoningParams("sonnet-latest", "xhigh", async () => catalog),
  ).rejects.toThrow(/unsupported/i);
});
