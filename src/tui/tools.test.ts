import { expect, test } from "bun:test";
import { rawDiff, toolPanel } from "@/tui/tools";

test("argument diffs come from tool input and never from disk", () => {
  const input = {
    file_path: "/definitely/not/a/real/file.ts",
    old_string: "a\nb",
    new_string: "c",
  };
  expect(rawDiff("Edit", input)).toEqual(["-a", "-b", "+c"]);
});

function panel(
  toolName: string,
  toolInput: Record<string, unknown>,
  content: string,
): string {
  const view = {
    row: {
      key: "t",
      kind: "tool_call" as const,
      toolCallId: "t",
      toolName,
      toolInput,
      argumentsComplete: true,
      status: "ready" as const,
      result: { content, isError: false },
    },
    input: toolInput,
    complete: true,
    live: false,
    expanded: false,
  };
  return Bun.stripANSI(toolPanel(view).render(80).join("\n"));
}

test("tool output cannot smuggle terminal control sequences", () => {
  const shown = toolPanel({
    row: {
      key: "t",
      kind: "tool_call",
      toolCallId: "t",
      toolName: "Bash",
      toolInput: { command: "echo \x1b[2Jhi" },
      argumentsComplete: true,
      status: "ready",
      result: { content: "\x1b[2Jowned\x07", isError: false },
    },
    input: { command: "echo \x1b[2Jhi" },
    complete: true,
    live: false,
    expanded: true,
  })
    .render(40)
    .join("\n");
  expect(shown).not.toContain("\x1b[2J");
  expect(shown).not.toContain("\x07");
  expect(Bun.stripANSI(shown)).toContain("owned");
});

test("a shell description does not repeat the verb its label carries", () => {
  const input = {
    command: "cat package.json",
    description: "Read package.json",
  };
  const shown = panel("Bash", input, "{}");
  expect(shown).toContain("Read package.json");
  expect(shown).not.toContain("Read Read");
});

test("Memory tool reads keep their Read memory header and summary", () => {
  const shown = panel(
    "Memory",
    { path: "people/ada.md" },
    '<memory_content path="people/ada.md" description="Ada">\none\ntwo\nthree\n</memory_content>',
  );
  expect(shown).toContain("Read memory");
  expect(shown).toContain("people/ada.md");
  expect(shown).not.toContain("memory_content");
});

test("a single-file patch does not repeat its file name under the header", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: demo.ts",
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  expect(rawDiff("ApplyPatch", { input: patch })).toEqual([
    "@@",
    "-old",
    "+new",
  ]);
});
