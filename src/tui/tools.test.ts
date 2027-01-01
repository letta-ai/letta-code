import { expect, test } from "bun:test";
import { theme as piTheme } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { ComposerEditor } from "@/tui/composer";
import { rawDiff, type ToolView, toolPanel } from "@/tui/tools";

const tui = new TuiAltScreen(new TuiVirtualTerminal());
new ComposerEditor(tui, async () => []);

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
  content: string | undefined,
  options: Partial<Pick<ToolView, "expanded" | "pending" | "previews">> & {
    raw?: boolean;
  } = {},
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
      result: content === undefined ? undefined : { content, isError: false },
    },
    input: toolInput,
    complete: true,
    expanded: false,
    ...options,
  };
  const output = toolPanel(view, tui, "/work").render(80).join("\n");
  return options.raw ? output : Bun.stripANSI(output);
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
    "/work",
  )
    .render(40)
    .join("\n");
  expect(shown).not.toContain("\x1b[2J");
  expect(shown).not.toContain("\x07");
  expect(Bun.stripANSI(shown)).toContain("owned");
});

test("shell commands use pi's call and output previews even with a description", () => {
  const input = { cmd: "cat package.json", description: "Read package.json" };
  const output = ["first", "second", "three", "four", "five", "six"].join("\n");
  const collapsed = panel("exec_command", input, output);
  expect(collapsed).toContain("$ cat package.json");
  expect(collapsed).toContain("six");
  expect(collapsed).not.toContain("first");
  expect(collapsed).not.toContain("Read package.json");
  expect(panel("exec_command", input, output, { expanded: true })).toContain(
    "first",
  );
  expect(panel("exec_command", input, undefined, { pending: true })).toContain(
    "$ cat package.json",
  );
});

test("pi read collapses results and uses the session directory for resource paths", () => {
  const input = { file_path: "/work/docs/AGENTS.md", offset: 2, limit: 3 };
  for (const name of ["Read", "read", "ReadFile", "read_file"]) {
    const result = '{ "message": "file contents" }';
    const collapsed = panel(name, input, result);
    expect(collapsed.trim().split("\n")).toEqual([
      "read resource docs/AGENTS.md:2-4 (ctrl+o to expand)",
    ]);
    expect(panel(name, input, result, { expanded: true })).toContain(result);
  }
});

test("pi grep, find, and ls use their own preview limits and argument aliases", () => {
  const cases = [
    {
      names: ["Grep", "grep", "GrepFiles", "grep_files"],
      input: { pattern: "TODO", path: "src", glob: "*.ts", head_limit: 30 },
      header: "grep /TODO/ in src (*.ts) limit 30",
      lines: 15,
    },
    {
      names: ["Glob", "glob"],
      input: { pattern: "*.ts", path: "src", limit: 30 },
      header: "find *.ts in src (limit 30)",
      lines: 20,
    },
    {
      names: ["LS", "ls", "ListDir", "list_dir"],
      input: { dir_path: "src", limit: 30 },
      header: "ls src (limit 30)",
      lines: 20,
    },
  ];
  for (const { names, input, header, lines } of cases) {
    const result = Array.from(
      { length: lines + 1 },
      (_, i) => `entry ${i + 1}`,
    ).join("\n");
    for (const name of names) {
      const collapsed = panel(name, input, result);
      expect(collapsed).toContain(header);
      expect(collapsed).toContain(`entry ${lines}`);
      expect(collapsed).not.toContain(`entry ${lines + 1}`);
      expect(panel(name, input, result, { expanded: true })).toContain(
        `entry ${lines + 1}`,
      );
    }
  }
});

test("pi write previews the new content and retains server approval diffs", () => {
  const input = {
    path: "/work/notes.txt",
    contents: Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join("\n"),
  };
  const collapsed = panel("Write", input, "success");
  expect(collapsed).toContain("write /work/notes.txt");
  expect(collapsed).toContain("line 10");
  expect(collapsed).not.toContain("line 11");
  expect(collapsed).not.toContain("success");
  expect(panel("write", input, "success", { expanded: true })).toContain(
    "line 11",
  );

  const pending = panel("Write", input, undefined, {
    pending: true,
    previews: [
      {
        mode: "advanced",
        fileName: "notes.txt",
        hunks: [
          {
            oldStart: 2,
            newStart: 2,
            lines: [{ type: "add", content: "server preview" }],
          },
        ],
      },
    ],
  });
  expect(pending).toContain("⧗ Awaiting approval");
  expect(pending).toContain("+2 server preview");
  expect(pending).not.toContain("line 1");
});

test("Memory tool reads keep their Read memory header and summary", () => {
  const shown = panel(
    "Memory",
    { path: "people/ada.md" },
    '<memory_content path="people/ada.md" description="Ada">\none\ntwo\nthree\n</memory_content>',
  );
  expect(shown).toContain("Read memory");
  expect(shown).toContain("people/ada.md");
  expect(shown).toContain("Read 3 lines");
  expect(shown).not.toContain("memory_content");
});

test("memory updates render diffs from their tool input", () => {
  const patch =
    "*** Begin Patch\n*** Update File: people/ada.md\n@@\n-old\n+new\n*** End Patch";
  expect(panel("memory_apply_patch", { patch }, "done")).toContain("+ new");
  expect(
    panel("memory", { old_string: "old", new_string: "new" }, "done"),
  ).toContain("+1 new");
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
    expect(
      panel(tool, { command: "false" }, "Exit code: 1", { raw: true }),
    ).toContain(piTheme.getBgAnsi("toolErrorBg"));
    expect(
      panel(tool, { command: "true" }, "Exit code: 0", { raw: true }),
    ).toContain(piTheme.getBgAnsi("toolSuccessBg"));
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
  const output = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  for (const name of ["Bash", "OtherTool"])
    expect(panel(name, { command: "ls" }, output)).toContain(
      "ctrl+o to expand",
    );
});
