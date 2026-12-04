import { describe, expect, test } from "bun:test";
import { withReportBackInstruction } from "@/tools/impl/external-fork-context";

describe("withReportBackInstruction", () => {
  test("returns the prompt unchanged without a parent conversation", () => {
    expect(withReportBackInstruction("do the task", undefined)).toBe(
      "do the task",
    );
  });

  test("asks the worker to report at turn end instead of calling back", () => {
    const prompt = withReportBackInstruction("do the task", "conv-123");
    expect(prompt.startsWith("do the task\n\n")).toBe(true);
    expect(prompt).toContain(
      "Your final message is delivered to the parent when your turn ends",
    );
    expect(prompt).toContain("end your turn and report it concisely");
    expect(prompt).not.toContain("letta -p");
    expect(prompt).not.toContain("Tell the person who asked now");
  });
});
