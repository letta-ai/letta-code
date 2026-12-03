import { expect, test } from "bun:test";
import { theme as piTheme } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { ComposerEditor } from "@/tui/composer";
import { rawDiff, toolPanel } from "@/tui/tools";

const tui = new TuiAltScreen(new TuiVirtualTerminal());

test("argument diffs come from tool input and never from disk", () => {
  const input = {
    file_path: "/definitely/not/a/real/file.ts",
    old_string: "a\nb",
    new_string: "c",
  };
  expect(rawDiff("Edit", input)).toEqual(["-1 a", "-2 b", "+1 c"]);
});

function panel(
  toolName: string,
  toolInput: Record<string, unknown>,
  content: string,
  raw = false,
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
    expanded: false,
  };
  const output = toolPanel(view, tui).render(80).join("\n");
  return raw ? output : Bun.stripANSI(output);
}

test("tool output cannot smuggle terminal control sequences", () => {
  const shown = toolPanel(
    {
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
      expanded: true,
    },
    tui,
  )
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
    "     ...",
    "- old",
    "+ new",
  ]);
});

test("approval diffs prefer numbered server hunks over argument fragments", () => {
  const hunks = [
    {
      oldStart: 10,
      newStart: 12,
      lines: [
        { type: "remove", content: "old" },
        { type: "add", content: "new" },
      ],
    },
  ];
  expect(
    rawDiff("Edit", { old_string: "local" }, [
      { mode: "advanced", fileName: "remote.ts", hunks },
    ]),
  ).toEqual(["remote.ts", "-10 old", "+12 new"]);
});

test("shell exit status selects the error background independently of the SDK flag", () => {
  for (const tool of ["Bash", "exec_command"]) {
    expect(panel(tool, { command: "false" }, "Exit code: 1", true)).toContain(
      piTheme.getBgAnsi("toolErrorBg"),
    );
    expect(panel(tool, { command: "true" }, "Exit code: 0", true)).toContain(
      piTheme.getBgAnsi("toolSuccessBg"),
    );
  }
});
test("multi-file patch names each path in its header", () => {
  const input =
    "*** Begin Patch\n*** Update File: demo.ts\n@@\n-old\n+new\n*** Add File: new.ts\n+hello\n*** End Patch";
  expect(panel("ApplyPatch", { input }, "done")).toContain(
    "Patch 2 files (demo.ts, new.ts)",
  );
});

test("collapsed shell and generic panels resolve the application expand binding", () => {
  new ComposerEditor(tui, async () => []);
  const output = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  for (const name of ["Bash", "OtherTool"])
    expect(panel(name, { command: "ls" }, output)).toContain(
      "ctrl+o to expand",
    );
});
