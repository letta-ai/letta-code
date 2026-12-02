import { expect, test } from "bun:test";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import { fakeSnapshot } from "@/test-utils/tui-fake-session";
import { unsupportedCommand } from "@/tui/presenter";
import { MemoryViewer } from "@/tui/session-pickers";
import { argumentDiffs, toolPanel, transcriptRows } from "@/tui/transcript";

function rendered(
  state: ReturnType<typeof fakeSnapshot>,
  approved = new Map<string, Record<string, unknown>>(),
) {
  return transcriptRows(state, {}, approved, new Map())
    .flatMap((c) => c.render(100))
    .map((s) => Bun.stripANSI(s).trim())
    .filter(Boolean);
}

const rows: TranscriptRow[] = [
  { key: "u1", kind: "user", text: "first" },
  { key: "a1", kind: "assistant", text: "reply" },
  { key: "u2", kind: "user", text: "queued", otid: "client-2" },
];

test("notices keep their position between committed rows", () => {
  const items = rendered(
    fakeSnapshot({
      rows,
      committed: 2,
      notices: [
        { id: "n1", index: 1, text: "Interrupted" },
        { id: "n2", index: 9, text: "dismissed", input: "/memory" },
      ],
    }),
  );
  expect(items).toEqual([
    "first",
    "Interrupted",
    "reply",
    "/memory",
    "dismissed",
    "queued",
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
  const live = rendered(fakeSnapshot({ rows, committed: 2, queue }));
  expect(live.includes("queued")).toBe(false);
  const committed = rendered(fakeSnapshot({ rows, committed: 3, queue }));
  expect(committed.includes("queued")).toBe(true);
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
  const screen = rendered(
    fakeSnapshot({ rows: [tool] }),
    new Map([["call", { command: "echo approved" }]]),
  ).join("\n");
  expect(screen).toContain("echo approved");
  expect(screen).not.toContain("streamed");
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
  const edit = argumentDiffs("Edit", {
    file_path: "/definitely/not/a/real/file.ts",
    old_string: "a\nb",
    new_string: "c",
  });
  expect(edit).toEqual(["-a", "-b", "+c"]);
});

test("memory paths remain display-only and cannot inject terminal sequences", () => {
  const entry = (relative_path: string) => ({
    relative_path,
    is_system: false,
    description: null,
    content: "",
    size: 0,
  });
  const picker = new MemoryViewer(
    [
      entry("system/persona.md"),
      entry("notes/../\x1b[2Jevil.md"),
      entry("/abs.md"),
    ],
    () => {},
  );
  const screen = picker.render(80).join("\n");
  expect(screen).not.toContain("\x1b[2J");
  for (const path of ["system/persona.md", "notes/../evil.md", "/abs.md"])
    expect(screen).toContain(path);
});

function memoryRead(path: string, content: string, isError = false): string {
  const input = { path };
  const row = {
    kind: "tool_call",
    key: "memory",
    toolName: "Memory",
    toolCallId: "call",
    toolInput: input,
    argumentsComplete: true,
    status: "ready",
    result: { content, isError },
  } as const;
  return Bun.stripANSI(toolPanel(row, input).render(80).join("\n"));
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
