import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isKittyProtocolActive,
  setKittyProtocolActive,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { submissionIntent } from "@/cli/app/terminal-view-model";
import { FakeTuiSession } from "@/test-utils/tui-fake-session";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { TuiApp } from "@/tui/tui-app";

const DEVICE = {
  isOnline: true,
  isProcessing: false,
  permissionMode: "standard",
  workingDirectory: "/work",
  memoryDirectory: null,
  pendingControlRequests: [],
  raw: {},
} as NonNullable<Snapshot["device"]>;

const ROWS: TranscriptRow[] = Array.from({ length: 12 }, (_, index) => ({
  key: `assistant-${index}`,
  kind: "assistant",
  text: `transcript line ${index}`,
}));

let kitty = false;
const apps: TuiApp[] = [];

beforeEach(() => {
  kitty = isKittyProtocolActive();
  setKittyProtocolActive(true);
});

afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
  setKittyProtocolActive(kitty);
});

function mount(columns: number, rows: number, patch: Partial<Snapshot> = {}) {
  const terminal = new TuiVirtualTerminal(columns, rows);
  const session = new FakeTuiSession({ device: DEVICE, ...patch });
  const app = new TuiApp(session, {
    connectionMode: "embedded",
    terminal,
    effortCycleEnabled: () => false,
  });
  apps.push(app);
  app.start();
  let exited = false;
  void app.waitUntilExit().then(() => {
    exited = true;
  });
  return {
    terminal,
    session,
    app,
    exited: () => exited,
    async screen() {
      app.tui.renderNow(true);
      return terminal.viewport();
    },
    type(text: string) {
      for (const char of text) terminal.send(char);
    },
  };
}

function tallWrite(session: FakeTuiSession, toolCallId: string) {
  return session.approval(
    "Write",
    { file_path: "/work/notes.md", content: "x" },
    {
      toolCallId,
      permissionSuggestions: [{ id: "allow-writes", text: "Yes, always" }],
      diffs: [
        {
          mode: "advanced",
          fileName: "notes.md",
          hunks: [
            {
              oldStart: 1,
              oldLines: 0,
              newStart: 1,
              newLines: 80,
              lines: Array.from({ length: 80 }, (_, line) => ({
                type: "add",
                content: `added ${line}`,
              })),
            },
          ],
        },
      ],
    } as never,
  );
}

for (const [columns, rows] of [
  [80, 24],
  [60, 10],
] as const) {
  test(`a tall approval keeps the transcript and every control visible at ${columns}x${rows}`, async () => {
    const ui = mount(columns, rows);
    ui.session.setRows(ROWS);
    ui.session.update({
      approvals: [tallWrite(ui.session, "call-1")],
      queue: [1, 2, 3, 4, 5].map((id) => ({
        id: `q${id}`,
        clientMessageId: `c${id}`,
        kind: "message",
        source: "user",
        content: `queued ${id}`,
        enqueuedAt: "now",
      })),
      turnActive: true,
    });
    const screen = await ui.screen();
    expect(screen).toHaveLength(rows);
    const title = screen.findIndex((line) => line.includes("Allow Write"));
    const transcript = screen.findLastIndex((line) =>
      line.includes("transcript line"),
    );
    expect(transcript).toBeGreaterThanOrEqual(0);
    expect(title).toBeGreaterThan(transcript);
    for (const control of ["1. Yes", "2. Yes, always", "3. No, and tell"])
      expect(screen.some((line) => line.includes(control))).toBe(true);
    expect(screen.slice(-3).join("\n")).toContain("Test Model");
  });
}

test("rendered rows never exceed the terminal width", async () => {
  const hostile = `wide ${"界".repeat(80)} \x1b[2Jtail`;
  for (const columns of [20, 39, 40, 80, 120]) {
    const ui = mount(columns, 24, { help: true });
    ui.session.setRows([
      { key: "u", kind: "user", text: hostile },
      {
        key: "a",
        kind: "assistant",
        text: `# ${hostile}\n\n| a | b |\n|---|---|\n| ${hostile} | 2 |`,
      },
      {
        key: "t",
        kind: "tool_call",
        toolCallId: "t",
        toolName: "Bash",
        toolInput: { command: `echo ${hostile}` },
        argumentsComplete: true,
        status: "complete",
        result: { content: hostile, isError: false },
      },
    ]);
    ui.session.update({ approvals: [tallWrite(ui.session, "call-w")] });
    for (const line of ui.app.tui.render(columns)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
      expect(line.includes("\x1b[2J")).toBe(false);
    }
  }
});

test("Kitty press and release pairs act once through the mounted app", async () => {
  const ui = mount(80, 24, { turnActive: true });
  ui.terminal.send("\x1b[27u");
  ui.terminal.send("\x1b[27;1:3u");
  ui.terminal.send("\x1b[9;2u");
  ui.terminal.send("\x1b[9;2:3u");
  ui.terminal.send("\x1b[99;5u");
  ui.terminal.send("\x1b[99;5:3u");
  await Bun.sleep(0);
  expect(ui.session.calls).toEqual(["interrupt", "permission:unrestricted"]);
  expect(ui.exited()).toBe(false);
  expect((await ui.screen()).at(-1)).toContain("Press Ctrl+C again to exit");
});

test("leading whitespace is preserved, so an indented /exit is a message", async () => {
  const ui = mount(80, 24);
  ui.type("   /exit");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.exited()).toBe(false);
  expect(ui.session.sent).toEqual(["   /exit"]);
  ui.type("/exit");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.exited()).toBe(true);
});

test("a failed send restores the draft, and an offline submit never clears it", async () => {
  const failing = mount(80, 24);
  failing.session.sendError = "server rejected the message";
  failing.type("keep me");
  failing.terminal.send("\r");
  await Bun.sleep(0);
  expect(failing.session.sent).toEqual(["keep me"]);
  expect(failing.app.editor.getText()).toBe("keep me");

  const offline = mount(80, 24, { status: "offline" });
  offline.type("still here");
  offline.terminal.send("\r");
  await Bun.sleep(0);
  expect(offline.session.sent).toEqual([]);
  expect(offline.app.editor.getText()).toBe("still here");
});

test("bracketed file pastes preserve image, text and audio order on submit", async () => {
  const ui = mount(80, 24);
  const dir = await mkdtemp(join(tmpdir(), "tui-paste-"));
  try {
    const audio = join(dir, "voice note.mp3");
    await writeFile(audio, Buffer.from([0xff, 0xfb, 0]));
    ui.terminal.send("\x1b[200~data:image/png;base64,YQ==\x1b[201~");
    ui.type("listen");
    ui.terminal.send(`\x1b[200~"${audio}"\x1b[201~`);
    expect(
      submissionIntent(ui.app.editor.getExpandedText(), false),
    ).toMatchObject({
      type: "send",
      content: [
        { type: "image", source: { data: "YQ==" } },
        { type: "text", text: "listen" },
        { type: "audio", source: { filename: "voice note.mp3", data: "//sA" } },
      ],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a large paste survives a dialog taking and returning the dock", async () => {
  const ui = mount(80, 24);
  const paste = Array.from({ length: 40 }, (_, line) => `pasted ${line}`).join(
    "\n",
  );
  ui.terminal.send(`\x1b[200~${paste}\x1b[201~`);
  const marker = ui.app.editor.getText();
  expect(marker).not.toContain("pasted 39");
  ui.session.update({ help: true });
  ui.terminal.send("x");
  ui.terminal.send("\x1b");
  expect(ui.session.snapshot().help).toBeUndefined();
  expect(ui.app.editor.getText()).toBe(marker);
  expect(ui.app.editor.getExpandedText()).toBe(paste);
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.session.sent).toEqual([paste]);
});

test("an approval preempts an open picker and the picker returns with its search", async () => {
  const ui = mount(100, 30, {
    picker: {
      kind: "model",
      models: [
        { id: "a", handle: "p/alpha", label: "Alpha", description: "" },
        { id: "b", handle: "p/beta", label: "Beta", description: "" },
      ],
    },
  });
  expect((await ui.screen()).join("\n")).toContain("Only showing models");
  expect((await ui.screen()).join("\n")).toContain("Alpha");
  ui.type("bet");
  expect((await ui.screen()).join("\n")).toContain("> bet");
  const request = ui.session.approval("Bash", { command: "ls" });
  ui.session.update({ approvals: [request] });
  expect((await ui.screen()).join("\n")).toContain("Run this command?");
  ui.terminal.send("1");
  expect(ui.session.decisions).toEqual([
    { request, response: { behavior: "allow" } },
  ]);
  const restored = (await ui.screen()).join("\n");
  expect(restored).toContain("> bet");
  expect(restored).not.toContain("Alpha");
});

test("reasoning selection sends the exact catalog entry on a short terminal", async () => {
  const models = ["low", "high"].map((level) => ({
    id: level,
    handle: "p/model",
    label: "Model",
    description: "",
    updateArgs: { reasoning_effort: level },
  }));
  const ui = mount(60, 10, { picker: { kind: "model", models } });
  ui.terminal.send("\r");
  ui.type("high");
  expect((await ui.screen()).join("\n")).toContain("high");
  ui.terminal.send("\r");
  expect(ui.session.calls).toContain(
    `selectModel:${JSON.stringify({ entry: models[1], handle: "p/model" })}`,
  );
});

test("a blocking question answers by question text and a posted question uses answer()", async () => {
  const questions = [
    {
      question: "Which color?",
      header: "Color",
      options: [
        { label: "Red", description: "warm" },
        { label: "Blue", description: "cool" },
      ],
    },
  ];
  const ui = mount(80, 24);
  const request = ui.session.approval("AskUserQuestion", { questions });
  ui.session.update({ approvals: [request] });
  expect((await ui.screen()).join("\n")).toContain("Which color?");
  ui.terminal.send("2");
  expect(ui.session.decisions[0]?.response).toEqual({
    behavior: "allow",
    updatedInput: { questions, answers: { "Which color?": "Blue" } },
  });
  const receipt = {
    type: "ask_user_question" as const,
    version: 2 as const,
    toolCallId: "posted",
    questions,
  };
  ui.session.update({ question: receipt });
  ui.terminal.send("\x1b");
  await Bun.sleep(0);
  expect(ui.session.answers).toEqual([
    { question: receipt, answers: undefined },
  ]);
});

test("stopping restores the main screen without replaying the transcript", () => {
  const ui = mount(80, 24);
  ui.session.setRows(ROWS);
  ui.app.tui.renderNow(true);
  const before = ui.terminal.writes.length;
  ui.app.stop();
  const tail = ui.terminal.writes.slice(before).join("");
  expect(tail).toContain("\x1b[?1049l");
  expect(tail).not.toContain("transcript line");
});

test("an unsupported command keeps the draft and is not sent", async () => {
  const ui = mount(80, 24, {
    device: { ...DEVICE, raw: { supported_commands: ["init", "compact"] } },
  });
  ui.type("/not-registered foo");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.session.sent).toEqual([]);
  expect(ui.app.editor.getText()).toBe("/not-registered foo");
  expect((await ui.screen()).at(-1)).toContain(
    "/not-registered is not available",
  );
});

test("footer only reports context usage when both counts are available", async () => {
  const ui = mount(90, 28, { tokens: 2000 });
  const footer = async () => (await ui.screen()).slice(-3).join("\n");
  expect(await footer()).not.toMatch(/[%?]\/0/);
  const modelEntry = {
    id: "current",
    handle: "p/current",
    label: "Current",
    description: "",
    updateArgs: { context_window: 200000 },
  };
  ui.session.update({ modelEntry, tokens: undefined });
  expect(await footer()).not.toContain("/200k");
  ui.session.update({ tokens: 50000 });
  expect(await footer()).toContain("25.0%/200k");
});

test("28-row model picker keeps both rules and hint around one row per model", async () => {
  const variants = ["low", "medium", "high"].map((level) => ({
    id: `sample-${level}`,
    handle: "p/sample",
    label: "Sample",
    description: "",
    updateArgs: { reasoning_effort: level },
  }));
  const other = Array.from({ length: 9 }, (_, index) => ({
    id: `other-${index}`,
    handle: `p/other-${index}`,
    label: `Other ${index}`,
    description: "",
  }));
  const ui = mount(100, 28, {
    modelEntry: variants[2],
    picker: { kind: "model", models: [...variants, ...other] },
  });
  const screen = await ui.screen();
  const hint = screen.findIndex((line) =>
    /enter to select.*to cancel/i.test(line),
  );
  expect(hint).toBeGreaterThan(0);
  expect(screen.slice(0, hint).some((line) => /^─{90,}/.test(line))).toBe(true);
  expect(screen[hint + 1]).toMatch(/^─{90,}/);
  expect(
    screen.filter((line) => /sample-(low|medium|high).*\[p\]/.test(line)),
  ).toHaveLength(1);
  expect(screen.join("\n")).toContain("sample-high");
  ui.terminal.send("\r");
  expect((await ui.screen()).join("\n")).toContain("Thinking Level");
});

test("a successful /new switch leaves the new target's composer empty", async () => {
  const ui = mount(80, 24);
  ui.session.send = async () =>
    ui.session.update({ status: "connecting", epoch: 1 });
  await ui.app.submit("/new");
  expect(ui.app.editor.getText()).toBe("");
});
test("rapid mode presses advance past an unconfirmed request", () => {
  const ui = mount(80, 24);
  ui.terminal.send("\x1b[9;2u");
  ui.terminal.send("\x1b[9;2u");
  expect(ui.session.calls).toEqual([
    "permission:unrestricted",
    "permission:acceptEdits",
  ]);
  ui.session.update({ device: { ...DEVICE, permissionMode: "acceptEdits" } });
  ui.session.update({ device: { ...DEVICE, permissionMode: "standard" } });
  ui.terminal.send("\x1b[9;2u");
  expect(ui.session.calls.at(-1)).toBe("permission:unrestricted");
});
test("completed tool retains its approved numbered hunk", async () => {
  const ui = mount(110, 40);
  const toolInput = {
    input:
      "*** Begin Patch\n*** Update File: demo.ts\n@@\n-old\n+new\n*** End Patch",
  };
  const request = ui.session.approval("ApplyPatch", toolInput, {
    toolCallId: "patch",
    diffs: [
      {
        mode: "advanced",
        fileName: "demo.ts",
        hunks: [
          {
            oldStart: 21,
            newStart: 21,
            lines: [{ type: "add", content: "numbered" }],
          },
        ],
      },
    ],
  });
  ui.session.update({ approvals: [request] });
  ui.session.decide(request, { behavior: "allow" });
  ui.session.setRows([
    {
      kind: "tool_call",
      key: "patch",
      toolCallId: "patch",
      toolName: "ApplyPatch",
      toolInput,
      argumentsComplete: true,
      status: "complete",
      result: { content: "done", isError: false },
    },
  ]);
  expect((await ui.screen()).join("\n")).toContain("+21 numbered");
});
test("error envelopes display one message and no run metadata", async () => {
  const ui = mount(100, 30);
  for (const obj of [
    { error: { message: "Read failed" } },
    { message: "Read failed", detail: "Read failed", run_id: "secret-id" },
  ]) {
    ui.session.update({ error: JSON.stringify(obj) });
    const screen = (await ui.screen()).join("\n");
    expect(screen.match(/Error: Read failed/g)).toHaveLength(1);
    expect(screen).not.toMatch(/run_id|\{"error"/);
  }
});
test("coalesces adjacent statuses and shows warnings in the transcript", async () => {
  const ui = mount(100, 30, {
    rows: ROWS.slice(0, 1),
    committed: 1,
    notices: [
      { id: "loading", index: 0, text: "Loading memory" },
      { id: "ready", index: 0, text: "Memory ready" },
      { id: "sync", index: 1, level: "warning", text: "Memory sync failed" },
    ],
  });
  ui.app.addNotice("Registration unavailable");
  const rows = await ui.screen();
  const status = rows.findIndex((row) => row.includes("Memory ready"));
  const message = rows.findIndex((row) => row.includes("transcript line 0"));
  const warning = rows.findIndex((row) =>
    row.includes("Warning: Memory sync failed"),
  );
  expect(status).toBeGreaterThan(0);
  expect(message).toBeGreaterThan(status);
  expect(warning).toBeGreaterThan(message);
  expect(rows[warning - 1]?.trim()).toBe("");
  expect(rows[warning + 2]).toContain("Warning: Registration unavailable");
  expect(rows.join("\n")).not.toContain("Loading memory");
});
test("approval replaces the streaming status", async () => {
  const ui = mount(100, 35, { turnActive: true });
  ui.session.update({
    approvals: [ui.session.approval("Bash", { command: "pwd" })],
  });
  expect((await ui.screen()).join("\n")).toContain("Waiting for approval…");
});
test.each([
  ["google_ai/gemini-4-neon", "xhigh", false, "max"],
  ["anthropic/claude-fable-5-2", "xhigh", true, "xhigh"],
  ["anthropic/claude-opus-5-5", "max", true, "max"],
  ["anthropic/claude-sonnet-4-6", "xhigh", false, "max"],
  ["anthropic/claude-sonnet-5-5", "max", true, "max"],
  ["openai/gpt-6.2-astra", "xhigh", true, "xhigh"],
] as const)(
  "effort picker for %s labels and submits %s",
  async (handle, current, distinct, label) => {
    const models = ["low", "xhigh", ...(distinct ? ["max"] : [])].map(
      (level) => ({
        id: `${handle}-${level}`,
        handle,
        label: "Model",
        description: "",
        updateArgs: { reasoning_effort: level },
      }),
    );
    const entry = models.find(
      (model) => model.updateArgs.reasoning_effort === current,
    );
    const ui = mount(100, 35, {
      modelEntry: entry,
      picker: { kind: "model", models },
    });
    ui.terminal.send("\r");
    const screen = (await ui.screen()).join("\n");
    expect(screen).toContain(`✓ ${label}`);
    expect(screen).not.toMatch(
      /cycles thinking|~[0-9]+k tokens|to set as default/i,
    );
    if (!distinct) expect(screen).not.toContain("xhigh");
    ui.terminal.send("\r");
    expect(ui.session.calls).toContain(
      `selectModel:${JSON.stringify({ entry, handle })}`,
    );
  },
);
test("memory reader pages to the end and escapes back to the same file", async () => {
  const content = Array.from({ length: 80 }, (_, i) => `memory line ${i}`).join(
    "\n",
  );
  const ui = mount(100, 28, {
    memory: {
      agentId: "agent-test",
      entries: [
        {
          relative_path: "notes.md",
          description: "notes",
          is_system: false,
          content,
          size: content.length,
        },
      ],
    },
  });
  ui.terminal.send("\r");
  for (let i = 0; i < 10; i++) {
    await ui.screen();
    ui.terminal.send("\x1b[6~");
  }
  expect((await ui.screen()).join("\n")).toContain("memory line 79");
  ui.terminal.send("\x1b");
  expect((await ui.screen()).join("\n")).toContain("Agent memory");
});
test("API-key login guard has no browser action", async () => {
  const before = process.env.LETTA_API_KEY;
  try {
    process.env.LETTA_API_KEY = "test";
    const ui = mount(90, 28, { login: true });
    await Bun.sleep(0);
    const screen = (await ui.screen()).join("\n");
    expect(screen).toContain("unset it");
    expect(screen).not.toContain("Open the browser again");
  } finally {
    if (before === undefined) delete process.env.LETTA_API_KEY;
    else process.env.LETTA_API_KEY = before;
  }
});

test("agent and conversation pickers search beyond the first page", async () => {
  const agents = mount(110, 35);
  const cursors: (string | null | undefined)[] = [];
  agents.session.listAgents = async (cursor) => {
    cursors.push(cursor);
    return {
      agents: [
        {
          id: cursor ? "agent-older" : "agent-recent",
          name: cursor ? "Older project" : "Recent",
          last_run_completion: null,
          description: null,
          model: null,
        },
      ],
      nextCursor: cursor ? null : "cursor",
    };
  };
  agents.session.update({ picker: { kind: "agents" } });
  await Bun.sleep(0);
  agents.type("agent-older");
  await Bun.sleep(0);
  expect(cursors).toEqual([null, "cursor"]);
  expect((await agents.screen()).join("\n")).toContain("Older project");
  const conv = mount(110, 35);
  conv.session.conversations.listConversations = async (query) =>
    (query?.after
      ? [{ id: "conv-older", summary: "Research notes" }]
      : Array.from({ length: 50 }, (_, i) => ({ id: `conv-${i}` }))) as never;
  conv.session.update({ picker: { kind: "resume" } });
  await Bun.sleep(0);
  conv.type("Research");
  await Bun.sleep(0);
  expect((await conv.screen()).join("\n")).toContain("conv-older");
});
test("dismissed pagination ignores a late page and stops following cursors", async () => {
  for (const kind of ["agents", "resume"] as const) {
    const ui = mount(90, 28);
    let resolve!: () => void;
    let calls = 0;
    const load = async () => {
      calls++;
      await new Promise<void>((done) => {
        resolve = done;
      });
    };
    ui.session.listAgents = async () => {
      await load();
      return { agents: [], nextCursor: "next" };
    };
    ui.session.conversations.listConversations = async () => {
      await load();
      return Array.from({ length: 50 }, (_, i) => ({ id: String(i) })) as never;
    };
    ui.session.update({ picker: { kind } });
    ui.type("older");
    ui.terminal.send("\x1b");
    resolve();
    await Bun.sleep(0);
    expect(calls).toBe(1);
    expect(ui.session.snapshot().picker).toBeUndefined();
  }
});
test("file autocomplete keeps the full active prefix through spaces", async () => {
  const ui = mount(100, 30);
  const queries: string[] = [];
  ui.session.searchFiles = async (query) => {
    queries.push(query);
    return ["nested/file with spaces.md"];
  };
  ui.type("read @nested/file");
  await Bun.sleep(120);
  ui.type(" with");
  await Bun.sleep(120);
  expect(queries).toContain("nested/file with");
  ui.terminal.send("\t");
  await Bun.sleep(120);
  expect(ui.app.editor.getText()).toContain("read @nested/file with spaces.md");
});

test("chat preserves pi's single separator at message and tool boundaries", async () => {
  const ui = mount(86, 36);
  ui.session.setRows([
    { key: "u1", kind: "user", text: "First question" },
    { key: "a", kind: "assistant", text: "Assistant reply" },
    { key: "u2", kind: "user", text: "Next question" },
    { key: "r", kind: "reasoning", text: "Check the directory" },
    {
      key: "t",
      kind: "tool_call",
      toolName: "Bash",
      toolCallId: "t",
      toolInput: { command: "pwd" },
      argumentsComplete: true,
      status: "ready",
      result: { content: "/work", isError: false },
    },
  ]);
  const screen = await ui.screen();
  const at = (text: string) =>
    screen.findIndex((line) => line.trim().startsWith(text));
  expect(at("Assistant reply") - at("First question")).toBe(3);
  expect(at("Next question") - at("Assistant reply")).toBe(3);
  expect(at("Thought") - at("Next question")).toBe(3);
  expect(at("$ pwd") - at("Thought")).toBe(3);
  expect(at("/work") - at("$ pwd")).toBe(2);
});

test("the editor embeds the shared context-tier spinner and removes it when idle", async () => {
  const ui = mount(86, 28, {
    tokens: 80,
    modelEntry: {
      updateArgs: { context_window: 100 },
    } as Snapshot["modelEntry"],
  });
  const intervals = spyOn(globalThis, "setInterval");
  try {
    ui.session.update({ turnActive: true });
    const border = Bun.stripANSI(ui.app.editor.render(86)[0] ?? "");
    expect(border).toContain("── ⠖⠉⠉⠑ Test Agent is ");
    expect(intervals).toHaveBeenCalledWith(expect.any(Function), 90);
  } finally {
    intervals.mockRestore();
  }
  ui.session.update({ turnActive: false });
  expect((await ui.screen()).join("\n")).not.toContain("Test Agent is ");
});

test("the visible startup header owns its trailing spacer for every first entry", async () => {
  const ui = mount(86, 32, { resumedHistory: true });
  const entries: TranscriptRow[] = [
    { key: "u", kind: "user", text: "First user" },
    { key: "a", kind: "assistant", text: "First assistant" },
    {
      key: "t",
      kind: "tool_call",
      toolName: "Bash",
      toolCallId: "t",
      toolInput: { command: "pwd" },
      argumentsComplete: true,
      status: "ready",
    },
  ];
  for (const entry of entries) {
    ui.session.setRows([entry]);
    const screen = await ui.screen();
    const headerEnd =
      screen.findIndex((line) => line.includes("Letta Code")) + 3;
    const firstText = screen.findIndex((line) =>
      line.includes(entry.kind === "tool_call" ? "$ pwd" : entry.text),
    );
    expect(firstText - headerEnd).toBe(entry.kind === "tool_call" ? 4 : 3);
  }
});

test.each(["0", "1"])(
  "editor uses a single cursor in hardware mode %s",
  async (mode) => {
    const previous = process.env.PI_HARDWARE_CURSOR;
    process.env.PI_HARDWARE_CURSOR = mode;
    try {
      const ui = mount(86, 25);
      for (const column of [0, 6]) {
        if (column) {
          ui.type("alpha beta");
          for (let i = 0; i < 4; i++) ui.terminal.send("\x1b[D");
        }
        await ui.screen();
        const draw = ui.terminal.writes.at(-1) ?? "";
        expect(draw).toContain(
          `;${column + 1}H\x1b[?25${mode === "1" ? "h" : "l"}`,
        );
        expect(draw.includes(`\x1b[7m${column ? "b" : " "}\x1b[27m`)).toBe(
          mode === "0",
        );
      }
    } finally {
      if (previous === undefined) delete process.env.PI_HARDWARE_CURSOR;
      else process.env.PI_HARDWARE_CURSOR = previous;
    }
  },
);

test("phase transitions use Ink's shimmer clock independently of the braille timer", () => {
  const ui = mount(86, 25);
  const intervals = spyOn(globalThis, "setInterval");
  const now = spyOn(performance, "now").mockReturnValue(0);
  try {
    ui.session.update({ turnActive: true });
    expect(intervals).toHaveBeenCalledWith(expect.any(Function), 50);
    const draw = () => ui.app.editor.render(86)[0];
    const first = draw();
    now.mockReturnValue(200);
    const tick = intervals.mock.calls.find(([, ms]) => ms === 50)?.[0];
    if (typeof tick !== "function") throw new Error("Missing shimmer tick");
    tick();
    expect(draw()).not.toEqual(first);
    expect(Bun.stripANSI(draw() ?? "")).toEqual(Bun.stripANSI(first ?? ""));
    ui.session.update({ executionPhase: "thinking" });
    expect(intervals).toHaveBeenCalledWith(expect.any(Function), 200);
    ui.session.update({ executionPhase: "responding" });
    expect(intervals).toHaveBeenCalledWith(expect.any(Function), 100);
  } finally {
    now.mockRestore();
    intervals.mockRestore();
  }
});

test("word deletion handles extended keyboard events once and preserves Ctrl+H", () => {
  const ui = mount(90, 26);
  for (const key of [
    "\x1b[119;5u",
    "\x1b[127;5u",
    "\x1b[127;3u",
    "\x1b[27;5;119~",
    "\x1b[27;5;127~",
    "\x1b[27;3;127~",
  ]) {
    ui.app.editor.setText("one two three");
    ui.terminal.send("\x1b[98;3u");
    ui.terminal.send(key);
    expect(ui.app.editor.getExpandedText()).toBe("one three");
  }
  ui.app.editor.setText("one two three");
  ui.terminal.send("\x1b[119;5:1u");
  ui.terminal.send("\x1b[119;5:3u");
  expect(ui.app.editor.getExpandedText()).toBe("one two ");
  ui.terminal.send("\x08");
  expect(ui.app.editor.getExpandedText()).toBe("one two");
});
