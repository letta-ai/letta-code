import { expect, test } from "bun:test";
import type {
  CanUseToolCallback,
  CanUseToolResponse,
  LettaCodeSession,
  SDKMessage,
} from "@letta-ai/letta-agent-sdk";
import { TerminalSession } from "@/cli/app/terminal-session";
import { connection } from "@/test-utils/terminal-session-connection";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { approvalDialog, DENIED_BY_USER } from "@/tui/dialogs";
import { TuiApp } from "@/tui/tui-app";

async function connected() {
  let controller!: ReadableStreamDefaultController<SDKMessage>;
  const messages = new ReadableStream<SDKMessage>({
    start(stream) {
      controller = stream;
    },
  });
  const session = {
    onDeviceStatus: () => () => {},
    getDeviceStatus: async () => ({}),
    ready: async () => ({}),
    recoverPendingApprovals: async () => ({}),
    listMessages: async () => ({ messages: [] }),
    listModels: async () => ({ entries: [] }),
    stream: () => messages.values(),
    close: () => controller.close(),
  } as unknown as LettaCodeSession;
  let approve!: CanUseToolCallback;
  const store = new TerminalSession((callback) => {
    approve = callback;
    return session;
  });
  void store.connect();
  await Bun.sleep(0);
  const ask = (
    name: string,
    input: Record<string, unknown>,
    toolCallId: string,
  ) => {
    let answer: CanUseToolResponse | undefined;
    void Promise.resolve(approve(name, input, { toolCallId } as never)).then(
      (response) => {
        answer = response;
      },
    );
    return () => answer;
  };
  return { store, ask };
}

test("a dialog can only answer the request it was built for", async () => {
  const { store, ask } = await connected();
  const first = ask("Bash", { command: "rm -rf build" }, "first");
  const second = ask("Bash", { command: "echo ok" }, "second");
  const [head, next] = store.snapshot().approvals;
  if (!head || !next) throw new Error("expected two approvals");
  const stale = approvalDialog(next, store);
  stale.handleInput("\r");
  await Bun.sleep(0);
  expect(first()).toBeUndefined();
  expect(second()).toBeUndefined();
  expect(store.snapshot().approvals).toHaveLength(2);

  approvalDialog(head, store).handleInput("\x1b");
  await Bun.sleep(0);
  expect(first()).toEqual({ behavior: "deny", message: DENIED_BY_USER });
  expect(second()).toBeUndefined();

  stale.handleInput("\r");
  await Bun.sleep(0);
  expect(second()).toEqual({ behavior: "allow" });
});

test("one keypress resolves one approval when several arrive together", async () => {
  const { store, ask } = await connected();
  const terminal = new TuiVirtualTerminal(80, 24);
  const app = new TuiApp(store, {
    connectionMode: "remote",
    terminal,
    effortCycleEnabled: () => false,
  });
  app.start();
  try {
    const first = ask("Bash", { command: "echo one" }, "one");
    const second = ask("Bash", { command: "echo two" }, "two");
    terminal.send("\r");
    terminal.send("\x1b[13;1:3u");
    await Bun.sleep(0);
    expect(first()).toEqual({ behavior: "allow" });
    expect(second()).toBeUndefined();
    app.tui.renderNow(true);
    expect((await terminal.viewport()).join("\n")).toContain("echo two");
    terminal.send("\x1b[B");
    for (const char of "use pnpm") terminal.send(char);
    terminal.send("\r");
    await Bun.sleep(0);
    expect(second()).toEqual({ behavior: "deny", message: "use pnpm" });
  } finally {
    app.stop();
  }
});

test("workspace trust requires the final preview page to be visible", async () => {
  const { store, ask } = await connected();
  const terminal = new TuiVirtualTerminal(60, 12);
  const app = new TuiApp(store, {
    connectionMode: "remote",
    terminal,
    effortCycleEnabled: () => false,
  });
  const screen = async () => {
    app.tui.renderNow(true);
    return (await terminal.viewport()).join("\n");
  };
  app.start();
  try {
    const first = 'Trust "/project"?';
    const last = 'permissions."allow" = ["Bash"]';
    const description = [
      first,
      ".letta/settings.json",
      `hooks."PreToolUse" = ["${"x".repeat(300)}"]`,
      last,
    ].join("\n");
    const decision = ask("TrustWorkspace", { description }, "trust");
    const initial = await screen();
    expect(initial).toContain(first);
    expect(initial).not.toContain(last);
    for (const key of ["y", "\r", "1", "\x1b[C", "y"]) terminal.send(key);
    expect(await screen()).toContain(last);
    expect(decision()).toBeUndefined();
    terminal.send("\x1b[D");
    expect(await screen()).toContain(first);
    terminal.send("y");
    terminal.send("\x1b[C");
    expect(await screen()).toContain(last);
    expect(decision()).toBeUndefined();
    terminal.resize(50, 12);
    expect(await screen()).toContain(first);
    terminal.send("y");
    terminal.send("\x1b[C");
    expect(await screen()).toContain(last);
    terminal.send("\x1b[121;1:2u");
    await screen();
    expect(decision()).toBeUndefined();
    terminal.send("y");
    await screen();
    expect(decision()).toEqual({ behavior: "allow" });
  } finally {
    app.stop();
    store.close();
  }
});

test("missing and blank workspace trust previews are denied before queuing", async () => {
  const { store, ask } = await connected();
  try {
    const missing = ask("TrustWorkspace", {}, "missing");
    const blank = ask("TrustWorkspace", { description: " \n\t" }, "blank");
    await Promise.resolve();
    expect(missing()?.behavior).toBe("deny");
    expect(blank()?.behavior).toBe("deny");
    expect(store.snapshot().approvals).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("a disconnect denies pending approvals and returns the dock to the editor", async () => {
  const { store, ask } = await connected();
  const terminal = new TuiVirtualTerminal(80, 24);
  const app = new TuiApp(store, {
    connectionMode: "remote",
    terminal,
    effortCycleEnabled: () => false,
  });
  app.start();
  try {
    const pending = ask("Bash", { command: "sleep 60" }, "slow");
    store.close();
    await Bun.sleep(0);
    expect(pending()).toEqual({ behavior: "deny", message: "Disconnected" });
    terminal.send("\r");
    app.tui.renderNow(true);
    expect((await terminal.viewport()).join("\n")).not.toContain(
      "Run this command?",
    );
  } finally {
    app.stop();
  }
});

test("a nested script approval prompts while the turn stays running", async () => {
  const transport = connection();
  let approve!: CanUseToolCallback;
  const store = new TerminalSession((callback) => {
    approve = callback;
    return transport.session;
  });
  const terminal = new TuiVirtualTerminal(80, 24);
  const app = new TuiApp(store, {
    connectionMode: "remote",
    terminal,
    effortCycleEnabled: () => false,
  });
  const reading = store.connect();
  app.start();
  const ask = (
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<CanUseToolResponse> =>
    Promise.resolve(
      approve("Write", input, { toolCallId, permissionSuggestions: [] }),
    );
  try {
    await Bun.sleep(0);
    await store.send("Run the script");
    transport.push({
      type: "tool_call",
      uuid: "code",
      toolCallId: "code",
      toolName: "CodeMode",
      toolInput: { code: "await Write({ file_path: 'a.txt', content: 'a' })" },
    });
    transport.push({
      type: "loop_status",
      status: "EXECUTING_CLIENT_SIDE_TOOL",
      activeRunIds: ["run-1"],
    });
    await Bun.sleep(0);
    const denied = ask("nested-a", { file_path: "a.txt", content: "a" });
    transport.push({
      type: "loop_status",
      status: "EXECUTING_CLIENT_SIDE_TOOL",
      activeRunIds: ["run-1"],
    });
    await Bun.sleep(0);
    const running = store.snapshot();
    expect(running.turnActive).toBe(true);
    expect(
      running.approvals.map((approval) => approval.context?.toolCallId),
    ).toEqual(["nested-a"]);
    expect(
      running.rows.some(
        (row) => row.kind === "tool_call" && row.toolCallId === "nested-a",
      ),
    ).toBe(false);
    expect(
      running.rows.some(
        (row) => row.kind === "tool_call" && row.toolCallId === "code",
      ),
    ).toBe(true);
    app.tui.renderNow(true);
    const prompt = (await terminal.viewport()).join("\n");
    expect(prompt).toContain("Allow Write");
    expect(prompt).toContain("a.txt");
    expect(prompt).toContain("1. Yes");
    expect(prompt).toContain("2. No, and tell");
    expect(prompt).not.toContain("Yes, always");
    expect(prompt).toContain("Waiting for approval");

    terminal.send("\x1b");
    await Bun.sleep(0);
    expect(await denied).toEqual({
      behavior: "deny",
      message: DENIED_BY_USER,
    });
    expect(store.snapshot().approvals).toEqual([]);
    expect(store.snapshot().turnActive).toBe(true);
    expect(transport.abort).not.toHaveBeenCalled();

    const allowed = ask("nested-b", { file_path: "b.txt", content: "b" });
    transport.push({
      type: "loop_status",
      status: "EXECUTING_CLIENT_SIDE_TOOL",
      activeRunIds: ["run-1"],
    });
    await Bun.sleep(0);
    expect(store.snapshot().turnActive).toBe(true);
    expect(store.snapshot().approvals).toHaveLength(1);
    app.tui.renderNow(true);
    expect((await terminal.viewport()).join("\n")).toContain(
      "Allow Write b.txt",
    );
    terminal.send("\r");
    await Bun.sleep(0);
    expect(await allowed).toEqual({ behavior: "allow" });
    expect(store.snapshot().approvals).toEqual([]);
    expect(store.snapshot().turnActive).toBe(true);
    expect(transport.abort).not.toHaveBeenCalled();

    transport.push({
      type: "tool_result",
      uuid: "code-result",
      toolCallId: "code",
      content: "wrote a.txt",
      isError: false,
    });
    transport.push({
      type: "assistant",
      uuid: "done",
      content: "Wrote the file.",
    });
    await Bun.sleep(0);
    expect(store.snapshot().turnActive).toBe(true);
    expect(store.snapshot().rows.map((row) => row.kind)).toContain("assistant");
    app.tui.renderNow(true);
    const after = (await terminal.viewport()).join("\n");
    expect(after).toContain("Wrote the file.");
    expect(after).not.toContain("Allow Write");
  } finally {
    app.stop();
    store.close();
    await reading;
  }
});

test("allow always sends the server suggestion id", async () => {
  const { store } = await connected();
  let answer: CanUseToolResponse | undefined;
  const request = {
    name: "Bash",
    input: { command: "bun test" },
    context: {
      toolCallId: "t",
      permissionSuggestions: [{ id: "rule-7", text: "Yes, always for bun" }],
    } as never,
    resolve: (response: CanUseToolResponse) => {
      answer = response;
    },
  };
  const fake = {
    snapshot: () => ({ approvals: [request] }) as never,
    decide: (_request: unknown, response: CanUseToolResponse) =>
      request.resolve(response),
  };
  approvalDialog(request, fake).handleInput("2");
  expect(answer).toEqual({ behavior: "allow", updatedPermissions: ["rule-7"] });
  store.close();
});
