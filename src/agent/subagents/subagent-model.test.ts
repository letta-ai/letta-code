import { expect, test } from "bun:test";
import { installForbiddenModelsCloud } from "@/test-utils/forbidden-models-cloud";
import {
  clearRuntimeModelCatalogFixture,
  setupRuntimeModelCatalogFixture,
} from "@/test-utils/runtime-model-catalog";
import {
  resolveForkModelOverride,
  resolveSubagentModel,
} from "./subagent-model";

setupRuntimeModelCatalogFixture();

const base = {
  recommendedModel: "inherit",
  recommendedModelSource: "builtin" as const,
  billingTier: null,
  availableHandles: new Set<string>(),
  backendMode: "api" as const,
};

test("an inheriting subagent defers to the server only when the parent has no model", async () => {
  expect(
    await resolveSubagentModel({
      ...base,
      parentModelHandle: "openai/gpt-4.1",
      serverInheritsParentModel: true,
    }),
  ).toBe("openai/gpt-4.1");
  expect(
    await resolveSubagentModel({
      ...base,
      parentModelHandle: null,
      serverInheritsParentModel: true,
    }),
  ).toBe("inherit");
  expect(
    await resolveSubagentModel({
      ...base,
      userModel: "inherit",
      recommendedModel: "sonnet-4.6",
      parentModelHandle: null,
      serverInheritsParentModel: true,
    }),
  ).toBe("inherit");
  expect(
    await resolveSubagentModel({ ...base, parentModelHandle: null }),
  ).toBeNull();
});

test("an explicit fork model resolves on a cold start when GET /v1/models is forbidden", async () => {
  clearRuntimeModelCatalogFixture();
  const cloud = await installForbiddenModelsCloud();
  try {
    expect(
      await resolveForkModelOverride({
        userModel: "haiku",
        parentModelHandle: "anthropic/claude-sonnet-5",
      }),
    ).toMatchObject({
      modelHandle: "anthropic/claude-haiku-4-5",
      updateArgs: { context_window: 180_000, max_output_tokens: 64_000 },
    });
    expect(
      await resolveForkModelOverride({
        userModel: "anthropic/claude-opus-4-8",
      }),
    ).toMatchObject({ modelHandle: "anthropic/claude-opus-4-8" });
    await expect(
      resolveForkModelOverride({ userModel: "openai/gpt-4.1" }),
    ).rejects.toThrow("Fork model is not available: openai/gpt-4.1");
    expect(
      await resolveSubagentModel({
        ...base,
        recommendedModel: "haiku",
        recommendedModelSource: "user",
        parentModelHandle: null,
      }),
    ).toBe("haiku");
  } finally {
    await cloud.restore();
  }
});
