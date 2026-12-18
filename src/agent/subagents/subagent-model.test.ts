import { expect, test } from "bun:test";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { resolveSubagentModel } from "./subagent-model";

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
