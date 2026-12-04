import { expect, test } from "bun:test";
import type { TranscriptToolCallRow } from "@letta-ai/letta-agent-sdk";
import { submissionIntent, toolInput } from "@/cli/app/terminal-view-model";

test("approved arguments replace streamed arguments for the same tool call", () => {
  const row: TranscriptToolCallRow = {
    key: "t",
    kind: "tool_call",
    toolCallId: "call",
    toolName: "Bash",
    toolInput: { command: "echo streamed" },
    argumentsComplete: true,
    status: "ready",
  };
  const approved = new Map([["call", { command: "echo approved" }]]);
  expect(toolInput(row, approved).input).toEqual({ command: "echo approved" });
  expect(toolInput(row, new Map()).input).toEqual({ command: "echo streamed" });
});

test("only an exact /exit exits and an empty submit resumes a paused queue", () => {
  expect(submissionIntent("/exit", false)).toEqual({ type: "exit" });
  expect(submissionIntent("/exit  \n", false)).toEqual({ type: "exit" });
  expect(submissionIntent("  /exit", false)).toMatchObject({
    type: "send",
    text: "  /exit",
  });
  expect(submissionIntent("   ", true)).toEqual({ type: "resume_queue" });
  expect(submissionIntent("", false)).toEqual({ type: "none" });
});
