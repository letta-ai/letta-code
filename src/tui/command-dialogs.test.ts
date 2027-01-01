import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  isKittyProtocolActive,
  setKittyProtocolActive,
} from "@earendil-works/pi-tui";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { FakeTuiSession } from "@/test-utils/tui-fake-session";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { TuiApp } from "@/tui/tui-app";
import type { ConnectProviderEntry } from "@/types/protocol_v2";

const TOOLSETS = [
  { id: "auto", label: "Auto", description: "Auto-select based on the model" },
  { id: "default", label: "Default", description: "Standard tools" },
  { id: "codemode", label: "Code mode", description: "Code mode tools" },
];

const DEVICE = {
  isOnline: true,
  isProcessing: false,
  permissionMode: "standard",
  workingDirectory: "/work",
  memoryDirectory: null,
  pendingControlRequests: [],
  raw: {
    supported_commands: [
      "doctor",
      "reload",
      "channels",
      "upgrade-letta-code",
      "toolset",
      "secret",
      "fork",
      "recompile",
      "search",
      "feedback",
    ],
    current_toolset: "default",
    current_toolset_preference: "auto",
    available_toolsets: TOOLSETS,
  },
} as NonNullable<Snapshot["device"]>;

function provider(
  id: string,
  display_name: string,
  patch: Partial<ConnectProviderEntry> = {},
): ConnectProviderEntry {
  return {
    id,
    display_name,
    description: `${display_name} models`,
    provider_type: id,
    provider_name: id,
    provider_names: [id],
    requires_api_key: true,
    fields: [{ key: "apiKey", label: "API key", secret: true, required: true }],
    connected: { is_connected: false },
    connected_providers: [],
    ...patch,
  };
}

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

function mount(patch: Partial<Snapshot> = {}) {
  const terminal = new TuiVirtualTerminal(100, 30);
  const session = new FakeTuiSession({ device: DEVICE, ...patch });
  const app = new TuiApp(session, {
    connectionMode: "embedded",
    terminal,
    effortCycleEnabled: () => false,
  });
  apps.push(app);
  app.start();
  return {
    terminal,
    session,
    app,
    async screen() {
      app.tui.renderNow(true);
      return (await terminal.viewport()).join("\n");
    },
    type(text: string) {
      for (const char of text) terminal.send(char);
    },
  };
}

test("slash autocomplete and help list every wired app-server command", async () => {
  const ui = mount();
  for (const command of [
    "/doctor",
    "/reload",
    "/channels",
    "/upgrade-letta-code",
    "/toolset",
    "/secret",
    "/fork",
    "/recompile",
    "/search",
    "/feedback",
    "/connect",
  ]) {
    ui.app.editor.setText("");
    ui.type(command.slice(0, -1));
    await Bun.sleep(50);
    expect(await ui.screen()).toContain(`→ ${command.slice(1)} `);
  }
  ui.app.editor.setText("");
  ui.session.update({ help: true });
  ui.type("upgrade");
  expect(await ui.screen()).toContain("/upgrade-letta-code");
});

test("toolset picker marks the preference and sends the chosen toolset", async () => {
  const ui = mount({ dialog: { kind: "toolset" } });
  const screen = await ui.screen();
  expect(screen).toContain("Current toolset: Default");
  expect(screen).toMatch(/✓ Auto/);
  ui.terminal.send("\x1b[B");
  ui.terminal.send("\x1b[B");
  ui.terminal.send("\r");
  expect(ui.session.sent).toEqual(["/toolset codemode"]);
});

test("connect picker masks a typed API key and submits it once", async () => {
  const ui = mount({
    agentId: "agent-local-test",
    dialog: {
      kind: "connect",
      providers: [
        provider("anthropic", "Anthropic"),
        provider("openai-codex-oauth", "OpenAI (ChatGPT Plus/Pro)", {
          is_oauth: true,
          fields: undefined,
        }),
        provider("openai", "OpenAI", {
          connected: { is_connected: true, provider_name: "openai" },
        }),
      ],
    },
  });
  let screen = await ui.screen();
  expect(screen).toContain("Connect a provider");
  expect(screen).toMatch(/✓ OpenAI/);
  ui.type("anthropic");
  ui.terminal.send("\r");
  ui.type("sk-test-secret-value");
  screen = await ui.screen();
  expect(screen).toContain("Anthropic · API key (1/1)");
  expect(screen).not.toContain("sk-test-secret-value");
  expect(screen).toContain("•".repeat(20));
  ui.terminal.send("\r");
  expect(
    ui.session.calls.filter((call) => call.startsWith("provider:")),
  ).toEqual([
    `provider:${JSON.stringify({
      action: "connect",
      providerId: "anthropic",
      fields: { apiKey: "sk-test-secret-value" },
    })}`,
  ]);
});

test("connect picker explains browser sign-in and disconnects connected providers", async () => {
  const ui = mount({
    dialog: {
      kind: "connect",
      provider: "openai-codex-oauth",
      providers: [
        provider("openai-codex-oauth", "OpenAI (ChatGPT Plus/Pro)", {
          is_oauth: true,
          fields: undefined,
        }),
        provider("openai", "OpenAI", {
          connected: { is_connected: true, provider_name: "openai" },
        }),
      ],
    },
  });
  expect(await ui.screen()).toContain("letta connect openai-codex-oauth");
  ui.terminal.send("\r");
  ui.type("openai");
  ui.terminal.send("\x1b[B");
  ui.terminal.send("\r");
  expect(await ui.screen()).toContain("OpenAI · connected");
  ui.terminal.send("\x1b[B");
  ui.terminal.send("\r");
  expect(ui.session.calls).toContain(
    `provider:${JSON.stringify({ action: "disconnect", providerId: "openai" })}`,
  );
});

test("search dialog runs the typed query and opens the chosen result", async () => {
  const ui = mount({ dialog: { kind: "search", query: "" } });
  ui.type("needle");
  ui.terminal.send("\r");
  expect(ui.session.sent).toEqual(["/search needle"]);
  ui.session.update({
    dialog: {
      kind: "search",
      query: "needle",
      results: [
        {
          agent_id: "agent-test",
          conversation_id: "conv-found",
          message_type: "user_message",
          text: "where is the needle",
          date: null,
        },
      ],
    },
  });
  const screen = await ui.screen();
  expect(screen).toContain('1 results for "needle"');
  expect(screen).toContain("where is the needle");
  ui.terminal.send("\x1b[B");
  ui.terminal.send("\r");
  expect(ui.session.calls).toContain("open:conv-found");
});

test("feedback dialog sends the typed message through /feedback", async () => {
  const ui = mount({ dialog: { kind: "feedback" } });
  ui.type("the picker works");
  ui.terminal.send("\r");
  expect(ui.session.sent).toEqual(["/feedback the picker works"]);
  expect(ui.session.snapshot().dialog).toBeUndefined();
});

test("/secret set is sent without entering composer history", async () => {
  const ui = mount();
  ui.type("/secret set DEMO_TOKEN hunter2-value");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(ui.session.sent).toEqual(["/secret set DEMO_TOKEN hunter2-value"]);
  ui.terminal.send("\x1b[A");
  expect(ui.app.editor.getText()).not.toContain("hunter2-value");
});

test("/exit with trailing words exits instead of reaching the server", async () => {
  const ui = mount();
  let exited = false;
  void ui.app.waitUntilExit().then(() => {
    exited = true;
  });
  ui.type("/exit please");
  ui.terminal.send("\r");
  await Bun.sleep(0);
  expect(exited).toBe(true);
  expect(ui.session.sent).toEqual([]);
});
