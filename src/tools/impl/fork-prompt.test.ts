import { expect, test } from "bun:test";
import {
  FORK_PROMPT_CHARACTER_LIMIT,
  FORK_PROMPT_TARGET_CHARACTERS,
  validateForkPrompt,
} from "./fork-prompt";

test("forked task limit leaves headroom above the requested length", () => {
  expect(FORK_PROMPT_CHARACTER_LIMIT).toBe(2_500);
  expect(FORK_PROMPT_TARGET_CHARACTERS).toBe(1_000);
  expect(validateForkPrompt("x".repeat(2_500), true)).toBeUndefined();
  expect(validateForkPrompt("x".repeat(10_000), false)).toBeUndefined();

  const error = validateForkPrompt("x".repeat(2_501), true);
  expect(error).toContain("Forked task is 2501 characters; the limit is 2500.");
  expect(error).toContain("Keep forking and rewrite the task in under 1,000");
});
