import { expect, test } from "bun:test";
import {
  createKeyRouter,
  EXIT_ARM_MS,
  type KeyRouterActions,
  type KeyRouterState,
} from "@/tui/key-router";

const PRESS = { ctrlC: "\x1b[99;5u", esc: "\x1b[27u", shiftTab: "\x1b[9;2u" };
const RELEASE = {
  ctrlC: "\x1b[99;5:3u",
  esc: "\x1b[27;1:3u",
  shiftTab: "\x1b[9;2:3u",
};

function setup(patch: Partial<KeyRouterState> = {}) {
  const calls: string[] = [];
  const state: KeyRouterState = {
    dialogActive: false,
    online: true,
    offline: false,
    turnActive: false,
    editorEmpty: true,
    autocompleteOpen: false,
    queuedRecall: false,
    effortCycle: false,
    ...patch,
  };
  let clock = 0;
  const actions = new Proxy({} as KeyRouterActions, {
    get: (_target, name: string) => () => calls.push(name),
  });
  const route = createKeyRouter(
    () => state,
    actions,
    () => clock,
  );
  return {
    calls,
    state,
    route,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("a Kitty press followed by its release runs each shortcut once", () => {
  const router = setup({ turnActive: true });
  for (const key of ["ctrlC", "esc", "shiftTab"] as const) {
    expect(router.route(PRESS[key])).toEqual({ consume: true });
    expect(router.route(RELEASE[key])).toBeUndefined();
  }
  expect(router.calls).toEqual(["armExit", "interrupt", "cyclePermissionMode"]);
});

test("a release never counts as the second Ctrl+C press", () => {
  const router = setup();
  router.route(PRESS.ctrlC);
  router.route(RELEASE.ctrlC);
  router.route(RELEASE.ctrlC);
  expect(router.calls).toEqual(["armExit"]);
  router.route(PRESS.ctrlC);
  expect(router.calls).toEqual(["armExit", "exit"]);
});

test("exit arming expires and any other key disarms it", () => {
  const router = setup();
  router.route("\x03");
  router.advance(EXIT_ARM_MS + 1);
  router.route("\x03");
  expect(router.calls).toEqual(["armExit", "armExit"]);
  router.route("a");
  router.route("\x03");
  expect(router.calls).toEqual(["armExit", "armExit", "armExit"]);
});

test("a dialog owns every key before global shortcuts", () => {
  const router = setup({ dialogActive: true, turnActive: true });
  for (const key of ["\x03", "\x1b", "\x1b[Z", "\t", "\x14", "\x1b[A", "r"])
    expect(router.route(key)).toBeUndefined();
  expect(router.calls).toEqual([]);
});

test("Ctrl+C clears a draft before it can arm exit, and exits when not online", () => {
  const draft = setup({ editorEmpty: false });
  draft.route("\x03");
  expect(draft.calls).toEqual(["clearEditor"]);
  const offline = setup({ online: false, offline: true });
  offline.route("\x03");
  expect(offline.calls).toEqual(["exit"]);
});

test("Esc reaches an open autocomplete instead of interrupting", () => {
  const router = setup({ turnActive: true, autocompleteOpen: true });
  expect(router.route("\x1b")).toBeUndefined();
  expect(router.calls).toEqual([]);
});

test("paste and mouse payloads pass through even when they contain shortcut bytes", () => {
  const router = setup({ turnActive: true });
  expect(router.route("\x1b[200~\x03\x1b\x1b[201~")).toBeUndefined();
  expect(router.route("\x1b[<64;10;10M")).toBeUndefined();
  expect(router.calls).toEqual([]);
});

test("Up recalls a queued message only from an empty editor", () => {
  const typed = setup({ queuedRecall: true, editorEmpty: false });
  expect(typed.route("\x1b[A")).toBeUndefined();
  const empty = setup({ queuedRecall: true });
  expect(empty.route("\x1b[A")).toEqual({ consume: true });
  expect(empty.calls).toEqual(["recallQueued"]);
});
