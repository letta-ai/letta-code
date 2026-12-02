import { expect, test } from "bun:test";
import { buildModelSettings } from "./modify";

test.each([
  "zai_coding/glm-test",
  "zai-coding/glm-test",
  "lc-zai-coding/glm-test",
])("sends zAI Coding Plan settings for %s", (handle) => {
  expect(buildModelSettings(handle, { reasoning_effort: "high" })).toEqual({
    provider_type: "zai_coding",
    parallel_tool_calls: true,
    reasoning_effort: "high",
  });
});

test("supports an explicit zAI Coding Plan provider on a custom handle", () => {
  expect(
    buildModelSettings("custom-provider/glm-test", {
      provider_type: "zai_coding",
      reasoning_effort: "low",
      max_output_tokens: 4096,
      parallel_tool_calls: false,
    }),
  ).toEqual({
    provider_type: "zai_coding",
    parallel_tool_calls: false,
    reasoning_effort: "low",
    max_output_tokens: 4096,
  });
});

test.each(["zai/glm-test", "lc-zai/glm-test"])(
  "sends regular zAI settings for %s",
  (handle) => {
    expect(buildModelSettings(handle, { reasoning_effort: "high" })).toEqual({
      provider_type: "zai",
      parallel_tool_calls: true,
      reasoning_effort: "high",
    });
  },
);
