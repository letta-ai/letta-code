import { expect, test } from "bun:test";
import {
  formatScheduledTaskPrompt,
  parseScheduledTaskPrompt,
  type ScheduledTaskPromptInput,
} from "./scheduled-task-prompt";

const input: ScheduledTaskPromptInput = {
  name: "Daily report",
  timezone: "UTC",
  scheduledFor: new Date("2026-01-01T12:00:00Z"),
  currentTime: new Date("2026-01-01T12:00:01Z"),
  recurrence: { type: "one-off" },
  prompt: "Check the queue.\n\nReport any delays.",
};

test("scheduled tasks include the autonomous notice by default", () => {
  const text = formatScheduledTaskPrompt(input);
  expect(text).toContain("\n\nYou are running autonomously:");
  expect(text).toBe(
    formatScheduledTaskPrompt({ ...input, includeAutonomousNotice: true }),
  );
  expect(parseScheduledTaskPrompt(text)?.prompt).toBe(input.prompt);
});

test("omitting the notice preserves the prompt and its paragraph break", () => {
  const text = formatScheduledTaskPrompt({
    ...input,
    includeAutonomousNotice: false,
  });
  expect(text).toContain(
    `This is a one-off scheduled task.\n\nPrompt: ${input.prompt}`,
  );
  expect(parseScheduledTaskPrompt(text)).toEqual(
    parseScheduledTaskPrompt(formatScheduledTaskPrompt(input)),
  );
});
