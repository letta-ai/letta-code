import { expect, test } from "bun:test";
import {
  FORK_PROMPT_CHARACTER_LIMIT,
  FORK_PROMPT_TARGET_CHARACTERS,
  validateForkPrompt,
} from "./fork-prompt";

test("forked task limit leaves headroom above the requested length", () => {
  expect(FORK_PROMPT_CHARACTER_LIMIT).toBe(5_000);
  expect(FORK_PROMPT_TARGET_CHARACTERS).toBe(1_000);
  expect(validateForkPrompt("x".repeat(5_000), true)).toBeUndefined();
  expect(validateForkPrompt("x".repeat(10_000), false)).toBeUndefined();

  const error = validateForkPrompt("x".repeat(5_001), true);
  expect(error).toContain("Forked task is 5001 characters; the limit is 5000.");
  expect(error).toContain("Keep forking and rewrite the task in under 1,000");
});
