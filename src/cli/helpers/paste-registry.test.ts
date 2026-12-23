import { expect, test } from "bun:test";
import {
  allocatePaste,
  buildMessageContentFromDisplay,
  clearPlaceholdersInText,
  resolvePlaceholders,
} from "./paste-registry";

test("display line breaks do not rewrite return arrows inside stored pastes", () => {
  const content = "Press ↵ to submit\nNext line";
  const id = allocatePaste(content);
  const display = `Instructions↵[Pasted text #${id} +2 lines]↵Done`;
  try {
    const text = `Instructions\n${content}\nDone`;
    expect(resolvePlaceholders(display)).toBe(text);
    expect(buildMessageContentFromDisplay(display)).toEqual([
      { type: "text", text },
    ]);
  } finally {
    clearPlaceholdersInText(display);
  }
});

test("unknown paste placeholders remain visible", () => {
  expect(resolvePlaceholders("↵[Pasted text #0 +2 lines]")).toBe(
    "\n[Pasted text #0 +2 lines]",
  );
});
