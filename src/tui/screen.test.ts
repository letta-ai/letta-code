import { expect, test } from "bun:test";
import type { Terminal } from "@earendil-works/pi-tui";
import type {
  CanUseToolCallback,
  LettaCodeSession,
  SDKMessage,
} from "@letta-ai/letta-agent-sdk";
import { TerminalSession } from "@/cli/app/terminal-session";
import { runScreen } from "./screen";

test.each([
  [80, 24],
  [60, 10],
])(
  "an Enter release cannot decide the next approval at %ix%i",
  async (columns, rows) => {
    let receive!: (data: string) => void;
    let output = "";
    const noop = () => {};
    const terminal: Terminal = {
      columns,
      rows,
      kittyProtocolActive: true,
      start(input) {
        receive = input;
      },
      stop: noop,
      drainInput: async () => {},
      write(data) {
        output += data;
      },
      moveBy: noop,
      hideCursor: noop,
      showCursor: noop,
      clearLine: noop,
      clearFromCursor: noop,
      clearScreen: noop,
      setTitle: noop,
      setProgress: noop,
      setProgramStatus: noop,
    };
    let approve!: CanUseToolCallback;
    let sent = "";
    let attempt = 0;
    const stream = new ReadableStream<SDKMessage>();
    const store = new TerminalSession((cb) => {
      approve = cb;
      return {
        onDeviceStatus: () => noop,
        getDeviceStatus: async () => ({}),
        ready: async () => ({}),
        recoverPendingApprovals: async () => ({}),
        listMessages: async () => ({ messages: [] }),
        stream: () => stream.values(),
        send: async (text: string) => {
          sent = text;
          if (++attempt === 1) throw new Error("Retry");
        },
        close: noop,
      } as unknown as LettaCodeSession;
    });
    const running = runScreen(store, undefined, terminal);
    try {
      await Bun.sleep(20);
      const first = approve("Read", { path: "first" });
      const second = approve("Read", { path: "second" });
      const secondRequest = store.snapshot().approvals[1];
      receive("\r");
      expect((await first).behavior).toBe("deny");
      receive("\x1b[13;1:3u");
      expect(store.snapshot().approvals[0]).toBe(secondRequest);
      receive("\x1b[B");
      receive("\r");
      expect((await second).behavior).toBe("allow");
      const question = {
        header: "Fruit",
        question: "Choose a fruit",
        options: [
          { label: "Apples", description: "Red" },
          { label: "Oranges", description: "Orange" },
        ],
      };
      const answer = approve("AskUserQuestion", { questions: [question] });
      receive("\x1b[B");
      receive("\r");
      expect(await answer).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { [question.question]: "Oranges" } },
      });
      const other = approve("AskUserQuestion", { questions: [question] });
      receive("\x1b[B");
      receive("\x1b[B");
      receive("\r");
      receive("\x1b[200~Pears\x1b[201~");
      receive("\r");
      expect(await other).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { [question.question]: "Pears" } },
      });
      const denial = approve("Edit", { file_path: "demo.ts" });
      receive("\x1b[B");
      receive("\x1b[B");
      receive("\r");
      receive("\x1b[200~Keep the original\x1b[201~");
      receive("\r");
      expect(await denial).toMatchObject({
        behavior: "deny",
        message: "Keep the original",
      });
      receive("\x1b[200~  line one\nline two  \x1b[201~");
      receive("\r");
      await Bun.sleep(20);
      expect(sent).toBe("  line one\nline two  ");
      receive("\r");
      await Bun.sleep(20);
      expect(attempt).toBe(2);
      expect(sent).toBe("  line one\nline two  ");
      receive("\x1b[200~   /exit\x1b[201~");
      receive("\r");
      await Bun.sleep(0);
      expect(sent).toBe("   /exit");
    } finally {
      receive("/");
      receive("e");
      receive("x");
      receive("i");
      receive("t");
      receive("\r");
      await running;
      store.close();
    }
    expect(output).toContain("\x1b[?1049h");
    expect(output).toContain("\x1b[?1049l");
  },
);
