import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  isKittyProtocolActive,
  setKittyProtocolActive,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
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
  ui.type("/search foo");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.session.sent).toEqual([]);
  expect(ui.app.editor.getText()).toBe("/search foo");
  expect((await ui.screen()).at(-1)).toContain("/search is not available");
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
