import { expect, test } from "bun:test";
import { Writable } from "node:stream";
import { render } from "ink";
import type { ComponentProps } from "react";
import stripAnsi from "strip-ansi";
import { ToolCallMessage } from "@/cli/components/ToolCallMessageRich";

function renderResult(
  name: string,
  args: Record<string, unknown>,
  resultText: string,
  precomputedDiffs?: ComponentProps<typeof ToolCallMessage>["precomputedDiffs"],
  resultOk = true,
) {
  let output = "";
  const stdout = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        output += String(chunk);
        callback();
      },
    }),
    { columns: 100, rows: 24 },
  ) as unknown as NodeJS.WriteStream;
  const view = render(
    <ToolCallMessage
      remote
      precomputedDiffs={precomputedDiffs}
      line={{
        kind: "tool_call",
        id: "call",
        toolCallId: "call",
        name,
        argsText: JSON.stringify(args),
        phase: "finished",
        resultOk,
        resultText,
      }}
    />,
    { stdout, debug: true, patchConsole: false },
  );
  const frame = stripAnsi(output);
  view.unmount();
  view.cleanup();
  return frame;
}

test("remote Memory renders file and directory read summaries", () => {
  const cases = [
    {
      path: "people/ada.md",
      body: ["first line", "second line", "third line"],
      summary: "Read 3 lines",
    },
    {
      path: "people",
      body: [
        "# People",
        "",
        "Memory directory: /home/user/.letta/memory",
        "Paths in this memory are relative to the memory directory.",
        "<memory_files>",
        "  <file>people/ada.md</file>",
        "</memory_files>",
        "<deferred-memory>",
        "  <directory>people/team</directory>",
        "</deferred-memory>",
      ],
      summary: "Read index + 1 file, 1 dir",
    },
  ];

  for (const { path, body, summary } of cases) {
    const result = [
      `<memory_content path="${path}">`,
      ...body,
      "</memory_content>",
    ].join("\n");
    const output = renderResult("Memory", { path }, result);

    expect(output).toContain("Read memory");
    expect(output).toContain(summary);
    expect(output).not.toContain("<memory_content");
    expect(output).not.toContain(body[0] ?? "");
  }
});

test("remote file edits and writes render diffs from tool arguments", () => {
  const cases = [
    {
      name: "Edit",
      args: {
        file_path: "/missing/edit.txt",
        old_string: "before edit",
        new_string: "after edit",
      },
      changes: ["-  before edit", "+  after edit"],
    },
    {
      name: "MultiEdit",
      args: {
        file_path: "/missing/multi.txt",
        edits: [
          { old_string: "first old", new_string: "first new" },
          { old_string: "second old", new_string: "second new" },
        ],
      },
      changes: [
        "-  first old",
        "+  first new",
        "-  second old",
        "+  second new",
      ],
    },
    {
      name: "Write",
      args: { file_path: "/missing/write.txt", content: "written content" },
      changes: ["written content"],
    },
    {
      name: "ApplyPatch",
      args: {
        input:
          "*** Begin Patch\n*** Add File: a/new.txt\n+added text\n*** Update File: b/change.txt\n@@\n-old content\n+new content\n*** Delete File: c/gone.txt\n*** End Patch",
      },
      changes: [
        "added text",
        "-  old content",
        "+  new content",
        "Deleted c/gone.txt",
      ],
    },
  ];
  for (const { name, args, changes } of cases) {
    const output = renderResult(name, args, "Raw success result");
    for (const change of changes) expect(output).toContain(change);
    expect(output).not.toContain("Raw success result");
  }
});

test("remote patch prefers server hunks per file and falls back for files without previews", () => {
  const output = renderResult(
    "ApplyPatch",
    {
      input:
        "*** Begin Patch\n*** Update File: a\\config.txt\n@@\n-previous text\n+argument text\n*** Add File: b/config.txt\n+fallback text\n*** End Patch",
    },
    "Raw success result",
    new Map([
      [
        "call:a/config.txt",
        {
          mode: "advanced",
          fileName: "a/config.txt",
          hunks: [
            {
              oldStart: 0,
              newStart: 1,
              lines: [{ raw: "+server preview text" }],
            },
          ],
          oldStr: "",
          newStr: "",
        },
      ],
    ]),
  );
  expect(output.replaceAll("\\", "/")).toContain("Updated ./a/config.txt");
  expect(output).toContain("server preview text");
  expect(output).not.toContain("argument text");
  expect(output).toContain("fallback text");
});

test("remote Edit uses its edit label for precomputed hunks", () => {
  const output = renderResult(
    "Edit",
    {
      file_path: "a/config.txt",
      old_string: "old argument",
      new_string: "new argument",
    },
    "Raw success result",
    new Map([
      [
        "call",
        {
          mode: "advanced",
          fileName: "config.txt",
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: [{ raw: "-old server" }, { raw: "+new server" }],
            },
          ],
          oldStr: "",
          newStr: "",
        },
      ],
    ]),
  );
  expect(output.replaceAll("\\", "/")).toContain("Updated ./a/config.txt");
  expect(output).toContain("new server");
  expect(output).not.toContain("Wrote changes");
  expect(output).not.toContain("new argument");
});

test("remote task CRUD renders server checklist snapshots and preserves errors", () => {
  const tasks = [
    { taskId: "task_1", subject: "Update config", status: "completed" },
    { taskId: "task_2", subject: "Verify rollout", status: "in_progress" },
  ];
  for (const name of ["TaskCreate", "TaskUpdate", "TaskGet", "TaskList"]) {
    const output = renderResult(
      name,
      { taskId: "task_1" },
      JSON.stringify({ tasks }),
    );
    expect(output).toContain("☒ Update config");
    expect(output).toContain("☐ Verify rollout");
    expect(output).not.toContain('"taskId"');
  }
  expect(renderResult("TaskList", {}, '{"tasks":[]}')).toContain("No tasks");
  expect(
    renderResult("TaskUpdate", {}, "Task not found", undefined, false),
  ).toContain("Task not found");
});
