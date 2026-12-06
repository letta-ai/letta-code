import { expect, test } from "bun:test";
import type {
  CanUseToolCallback,
  CanUseToolResponse,
  LettaCodeSession,
  SDKMessage,
} from "@letta-ai/letta-agent-sdk";
import { TerminalSession } from "@/cli/app/terminal-session";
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
