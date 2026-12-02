import { afterEach, expect, test } from "bun:test";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { FakeTuiSession } from "@/test-utils/tui-fake-session";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { TuiApp } from "@/tui/tui-app";

const PRESS = { ctrlC: "\x1b[99;5u", esc: "\x1b[27u", shiftTab: "\x1b[9;2u" };
const RELEASE = {
  ctrlC: "\x1b[99;5:3u",
  esc: "\x1b[27;1:3u",
  shiftTab: "\x1b[9;2:3u",
};

function mount(patch: Partial<Snapshot> = {}) {
  const session = new FakeTuiSession(patch);
  const terminal = new TuiVirtualTerminal(80, 24);
  const app = new TuiApp(session, { connectionMode: "remote", terminal });
  app.start();
  apps.push(app);
  return { app, session, send: (data: string) => terminal.send(data) };
}
const apps: TuiApp[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});
test("releases and repeats cannot confirm exit or toggle a shortcut", async () => {
  const { app, send, session } = mount({ turnActive: true });
  let exited = false;
  void app.waitUntilExit().then(() => {
    exited = true;
  });
  send(PRESS.esc);
  send(RELEASE.esc);
  send("\x1b[27;1:2u");
  expect(session.calls).toEqual(["interrupt"]);
  send(PRESS.ctrlC);
  send(RELEASE.ctrlC);
  send("\x1b[99;5:2u");
  await Bun.sleep(0);
  expect(exited).toBe(false);
  send(PRESS.ctrlC);
  await Bun.sleep(0);
  expect(exited).toBe(true);
});
test("any other key disarms exit and ctrl+c clears a nonempty draft", async () => {
  const { app, send } = mount();
  let exited = false;
  void app.waitUntilExit().then(() => {
    exited = true;
  });
  send(PRESS.ctrlC);
  send("a");
  send(PRESS.ctrlC);
  expect(app.editor.getText()).toBe("");
  send(PRESS.ctrlC);
  await Bun.sleep(0);
  expect(exited).toBe(false);
});
test("up only recalls queued input when the editor is empty", async () => {
  const { app, send, session } = mount();
  session.queued = "queued";
  send("x");
  send("\x1b[A");
  expect(app.editor.getText()).toBe("x");
  send(PRESS.ctrlC);
  send("\x1b[A");
  await Bun.sleep(0);
  expect(app.editor.getText()).toBe("queued");
});
test("offline ctrl+c exits immediately", async () => {
  const { app, send } = mount({ status: "offline" });
  send(PRESS.ctrlC);
  await app.waitUntilExit();
});
test("bracketed pastes cannot interrupt an active turn", () => {
  const { session, send } = mount({ turnActive: true });
  send("\x1b[200~\x03\x1b\x1b[201~");
  send("\x1b[<64;10;10M");
  expect(session.calls).toEqual([]);
});
