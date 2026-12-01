import { expect, test } from "bun:test";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import { fakeSnapshot } from "@/test-utils/tui-fake-session";
import { argumentDiffs } from "@/tui/diff-view";
import { buildMemoryTree } from "@/tui/memory-viewer";
import type { ToolItem } from "@/tui/presenter";
import {
  presentTranscript,
  submissionIntent,
  unsupportedCommand,
} from "@/tui/presenter";
import { renderToolRow } from "@/tui/tool-row";

const options = {
  lifecycle: { finished: new Set<string>(), durations: new Map() },
  approvedArguments: new Map<string, Record<string, unknown>>(),
};

const rows: TranscriptRow[] = [
  { key: "u1", kind: "user", text: "first" },
  { key: "a1", kind: "assistant", text: "reply" },
  { key: "u2", kind: "user", text: "queued", otid: "client-2" },
];

test("notices keep their position between committed rows", () => {
  const items = presentTranscript(
    fakeSnapshot({
      rows,
      committed: 2,
      notices: [
        { id: "n1", index: 1, text: "Interrupted" },
        { id: "n2", index: 9, text: "dismissed", input: "/memory" },
      ],
    }),
    options,
  );
  expect(items.map((item) => item.key)).toEqual([
    "session-start",
    "u1",
    "notice:n1",
    "a1",
    "notice:n2",
    "u2",
  ]);
});

test("a queued echo is hidden until the server commits it", () => {
  const queue = [
    {
      id: "q",
      clientMessageId: "client-2",
      kind: "message",
      source: "user",
      content: "queued",
      enqueuedAt: "now",
    },
  ];
  const live = presentTranscript(
    fakeSnapshot({ rows, committed: 2, queue }),
    options,
  );
  expect(live.some((item) => item.key === "u2")).toBe(false);
  const committed = presentTranscript(
    fakeSnapshot({ rows, committed: 3, queue }),
    options,
  );
  expect(committed.some((item) => item.key === "u2")).toBe(true);
});

test("approved arguments replace streamed arguments for the same tool call", () => {
  const tool: TranscriptRow = {
    key: "t",
    kind: "tool_call",
    toolCallId: "call",
    toolName: "Bash",
    toolInput: { command: "echo streamed" },
    argumentsComplete: true,
    status: "ready",
  };
  const [, item] = presentTranscript(fakeSnapshot({ rows: [tool] }), {
    ...options,
    approvedArguments: new Map([["call", { command: "echo approved" }]]),
  });
  expect(item).toMatchObject({
    kind: "tool",
    input: { command: "echo approved" },
  });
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

test("commands the server does not list are reported as unsupported", () => {
  const raw = {
    supported_commands: ["init", "compact"],
    mod_commands: [{ id: "deploy", description: "Deploy" }],
    current_available_skills: [{ id: "review", description: "Review" }],
  };
  expect(unsupportedCommand("/search foo", raw)).toBe("search");
  for (const text of [
    "/init",
    "/model x",
    "/deploy",
    "/review",
    "hello",
    "/x/y",
  ])
    expect(unsupportedCommand(text, raw)).toBeUndefined();
  expect(unsupportedCommand("/search", undefined)).toBeUndefined();
});

test("argument diffs come from tool input and never from disk", () => {
  const [edit] = argumentDiffs("Edit", {
    file_path: "/definitely/not/a/real/file.ts",
    old_string: "a\nb",
    new_string: "c",
  });
  expect(
    edit && "diff" in edit ? edit.diff.hunks[0]?.lines : undefined,
  ).toEqual([{ raw: "-a" }, { raw: "-b" }, { raw: "+c" }]);
});

test("memory paths build a tree without escaping it", () => {
  const entry = (relative_path: string) => ({
    relative_path,
    is_system: false,
    description: null,
    content: "",
    size: 0,
  });
  const nodes = buildMemoryTree([
    entry("system/persona.md"),
    entry("notes/../\x1b[2Jevil.md"),
    entry("/abs.md"),
  ]);
  expect(nodes.map((node) => node.label)).toEqual([
    "abs.md",
    "notes/",
    "../",
    "evil.md",
    "system/",
    "persona.md",
  ]);
  expect(nodes.filter((node) => node.entry)).toHaveLength(3);
});

function memoryRead(path: string, content: string, isError = false): string {
  const item: ToolItem = {
    kind: "tool",
    key: "memory-1",
    row: {
      key: "memory-1",
      kind: "tool_call",
      toolCallId: "memory-1",
      toolName: "Memory",
      toolInput: { path },
      argumentsComplete: true,
      status: "ready",
      result: { content, isError },
    },
    input: { path },
    inputComplete: true,
    live: false,
  };
  return Bun.stripANSI(renderToolRow(item, 80, { expanded: false }).join("\n"));
}

test("Memory tool reads render as a Read memory summary", () => {
  const file = memoryRead(
    "people/ada.md",
    '<memory_content path="people/ada.md" description="Ada">\none\ntwo\nthree\n</memory_content>',
  );
  expect(file).toContain("Read memory");
  expect(file).toContain("people/ada.md");
  expect(file).toContain("Read 3 lines");
  expect(file).not.toContain("memory_content");

  const directory = memoryRead(
    "people",
    JSON.stringify({
      message: [
        '<memory_content path="people">',
        "# People",
        "",
        "Memory directory: /home/user/.letta/memory",
        "Paths in this memory are relative to the memory directory.",
        "",
        "<memory_files>",
        "  <file>people/a.md</file>",
        "  <file>people/b.md</file>",
        "</memory_files>",
        "",
        "<deferred-memory>",
        "  <directory>people/team</directory>",
        "</deferred-memory>",
        "</memory_content>",
      ].join("\n"),
    }),
  );
  expect(directory).toContain("Read index + 2 files, 1 dir");
  expect(directory).not.toContain("memory_content");

  const failed = memoryRead("nope.md", "Memory file not found: nope.md", true);
  expect(failed).toContain("Memory file not found: nope.md");
});
