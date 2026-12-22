import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { MEMFS_DISABLED_TAG } from "@/agent/agent-tags";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { __testSetBackend } from "@/backend";
import { createAssistantMessageStream } from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local/local-backend";
import { TerminalSession } from "@/cli/app/terminal-session";
import {
  appendExternalTranscriptEntries,
  getReflectionTranscriptState,
} from "@/cli/helpers/reflection-transcript";
import { installLocalManagedModPackage } from "@/mods/package-installer";
import { saveWorkspaceTrust } from "@/permissions/workspace-trust";
import { settingsManager } from "@/settings-manager";
import { waitFor } from "@/test-utils/listener-auth-fixture";
import { removeTestDir } from "@/test-utils/test-fs";
import { TuiVirtualTerminal } from "@/test-utils/tui-virtual-terminal";
import { loadTools } from "@/tools/manager";
import { TuiApp } from "@/tui/tui-app";
import { __testOverrideLocalSecretStorage } from "@/utils/secrets-store";
import { workspaceKey } from "@/utils/workspace-trust";
import { startAppServer } from "@/websocket/app-server";
import { reloadListenerModAdapter } from "@/websocket/listener/mod-adapter";

async function journalSealed(directory: string) {
  const files = (await readdir(directory, { recursive: true })).map(String);
  return files
    .filter((file) => /owner-\d+$/.test(file))
    .every((file) => files.includes(`${file}.sealed`));
}

async function harness() {
  mock.restore();
  const directory = await mkdtemp(join(tmpdir(), "terminal-commands-"));
  const project = join(directory, "project");
  const mods = join(directory, "mods");
  await Promise.all([mkdir(project), mkdir(mods)]);
  const env = {
    LETTA_CONFIG_DIR: directory,
    LETTA_BASE_URL: "https://example.invalid",
    LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1",
    LETTA_LOCAL_BACKEND_DIR: join(directory, "backend"),
    LETTA_LOCAL_BACKEND_EXECUTOR: "deterministic-reflection",
    LETTA_CODE_BIN: process.execPath,
    LETTA_CODE_BIN_ARGS_JSON: JSON.stringify([
      "--loader=.md:text",
      "--loader=.mdx:text",
      "--loader=.txt:text",
      "run",
      resolve(import.meta.dir, "../../index.ts"),
    ]),
    LETTA_FS_SANDBOX: "0",
  };
  const previous = Object.entries(env).map(
    ([key]) => [key, process.env[key]] as const,
  );
  const previousFetch = globalThis.fetch;
  Object.assign(process.env, env);
  await settingsManager.reset();
  await settingsManager.initialize();
  const modelInputs: string[] = [];
  let modelGate: { entered: () => void; release: Promise<void> } | undefined;
  const backend = new LocalBackend({
    storageDir: env.LETTA_LOCAL_BACKEND_DIR,
    memfsEnabled: true,
    executor: {
      async execute(input) {
        modelInputs.push(JSON.stringify(input.body ?? {}));
        if (modelGate) {
          const gate = modelGate;
          modelGate = undefined;
          gate.entered();
          await gate.release;
        }
        return createAssistantMessageStream();
      },
    },
  });
  __testSetBackend(backend);
  clearAvailableModelsCache();
  const vault = new Map<string, string>();
  __testOverrideLocalSecretStorage({
    get: async (name) => vault.get(name) ?? null,
    set: async (name, value) => {
      vault.set(name, value);
    },
    delete: async (name) => vault.delete(name),
  });
  const feedback: Record<string, unknown>[] = [];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/v1/metadata/feedback"))
      return previousFetch(input, init);
    feedback.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const agent = await backend.createAgent({
    name: "Command test",
    tags: [MEMFS_DISABLED_TAG],
  });
  const server = await startAppServer({
    listen: "ws://127.0.0.1:0",
    startProcessServices: false,
    async initializeRuntime(runtime) {
      runtime.bootWorkingDirectory = project;
      await reloadListenerModAdapter(runtime);
      await loadTools();
    },
  });
  const client = new LettaAgentClient({
    backend: "remote",
    url: server.controlUrl,
  });
  const open = (agentId: string) =>
    new TerminalSession(
      (canUseTool, target) =>
        client.resumeSession(target ?? agentId, { canUseTool }),
      client,
    );
  const store = open(agent.id);
  const reading = store.connect();
  await waitFor(
    () => store.snapshot().status === "online" && !!store.snapshot().device,
    "Terminal did not connect",
  );
  return {
    agent,
    backend,
    store,
    vault,
    feedback,
    project,
    mods,
    modelInputs,
    holdNextTurn() {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      modelGate = { entered: entered.resolve, release: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
    open,
    async run(text: string) {
      await store.send(text);
      return store.snapshot();
    },
    async online() {
      await waitFor(
        () => store.snapshot().status === "online",
        "Terminal did not reconnect",
      );
    },
    async close() {
      store.close();
      await client.close();
      await server.close();
      await reading;
      for (let i = 0; i < 300 && !(await journalSealed(directory)); i++)
        await Bun.sleep(10);
      globalThis.fetch = previousFetch;
      __testOverrideLocalSecretStorage(null);
      __testSetBackend(null);
      clearAvailableModelsCache();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await settingsManager.reset();
      await removeTestDir(directory);
    },
  };
}

let app: Awaited<ReturnType<typeof harness>>;

beforeAll(async () => {
  app = await harness();
}, 30_000);

afterAll(async () => {
  await app.close();
}, 30_000);

test("built-in commands with arguments stay local instead of reaching execute_command", async () => {
  expect((await app.run("/help commands")).help).toBe(true);
  app.store.closeHelp();
  expect((await app.run("/usage now")).commandOutput).toContain("usage");
  expect((await app.run("/history older")).error).toBeUndefined();
  expect((await app.run("/mcp list")).commandOutput).toContain(
    "letta mcp --help",
  );
  expect((await app.run("/login again")).commandOutput).toContain(
    "run /login there",
  );
  expect((await app.run("/logout now")).commandOutput).toContain(
    "app-server host",
  );
  expect((await app.run("/skills all")).skills).toBeArray();
  app.store.closeSkills();
  expect((await app.run("/agents mine")).picker?.kind).toBe("agents");
  app.store.closePicker();
  expect((await app.run("/queue everything")).commandOutput).toBe(
    "The queue is empty.",
  );
  const before = app.store.conversationId;
  await app.run("/new please");
  await app.online();
  expect(app.store.conversationId).not.toBe(before);
  const fresh = app.store.conversationId;
  await app.run("/clear all of it");
  await app.online();
  expect(app.store.conversationId).not.toBe(fresh);
  expect(app.store.snapshot().error).toBeUndefined();
}, 30_000);

test("/toolset opens a picker and switches through update_toolset", async () => {
  const opened = await app.run("/toolset");
  expect(opened.dialog).toEqual({ kind: "toolset" });
  const raw = opened.device?.raw ?? {};
  expect(raw.available_toolsets).toContainEqual(
    expect.objectContaining({ id: "codemode" }),
  );
  expect((await app.run("/toolset codemode")).commandOutput).toMatch(
    /^Switched toolset to .+ \(manual override\)\.$/,
  );
  expect(app.store.snapshot().dialog).toBeUndefined();
  await waitFor(
    () =>
      app.store.snapshot().device?.raw?.current_toolset_preference ===
      "codemode",
    "Device status did not report the codemode preference",
  );
  expect(app.store.snapshot().device?.raw?.current_toolset).toBe("codemode");
  expect((await app.run("/toolset auto")).commandOutput).toMatch(
    /^Toolset mode set to auto \(currently .+\)\.$/,
  );
  expect((await app.run("/toolset nonsense")).error).toContain(
    'Unknown toolset "nonsense"',
  );
}, 30_000);

test("/connect lists local providers and connects then disconnects one", async () => {
  await app.run("/connect");
  await waitFor(
    () => !!app.store.snapshot().dialog?.kind && !dialogBusy(app.store),
    "Providers did not load",
  );
  const dialog = app.store.snapshot().dialog;
  if (dialog?.kind !== "connect") throw new Error("Connect dialog missing");
  const anthropic = dialog.providers?.find((entry) => entry.id === "anthropic");
  expect(anthropic?.connected.is_connected).toBe(false);
  expect(anthropic?.fields).toContainEqual(
    expect.objectContaining({ key: "apiKey", secret: true }),
  );
  await app.store.changeProvider({
    action: "connect",
    providerId: "anthropic",
    fields: { apiKey: "sk-ant-integration-value" },
  });
  expect(app.store.snapshot()).toMatchObject({
    dialog: undefined,
    commandOutput:
      "Connected Anthropic. Use /model to choose one of its models.",
  });
  expect(JSON.stringify(app.store.snapshot())).not.toContain(
    "sk-ant-integration-value",
  );
  await app.run("/connect anthropic");
  await waitFor(() => !dialogBusy(app.store), "Providers did not reload");
  const reloaded = app.store.snapshot().dialog;
  if (reloaded?.kind !== "connect") throw new Error("Connect dialog missing");
  expect(reloaded.provider).toBe("anthropic");
  expect(
    reloaded.providers?.find((entry) => entry.id === "anthropic")?.connected
      .is_connected,
  ).toBe(true);
  await app.store.changeProvider({
    action: "disconnect",
    providerId: "anthropic",
  });
  expect(app.store.snapshot().commandOutput).toBe("Disconnected Anthropic.");
}, 30_000);

function dialogBusy(store: TerminalSession) {
  const dialog = store.snapshot().dialog;
  return dialog?.kind === "connect" && !!dialog.busy;
}

test("/secret manages agent secrets without echoing values", async () => {
  expect((await app.run("/secret")).commandOutput).toContain(
    "/secret set KEY value",
  );
  expect(
    (await app.run("/secret set demo_token hunter2-value")).commandOutput,
  ).toBe("Secret '$DEMO_TOKEN' set.");
  expect([...app.vault.values()]).toContain("hunter2-value");
  const listed = await app.run("/secret list");
  expect(listed.commandOutput).toContain("$DEMO_TOKEN");
  expect(JSON.stringify(listed)).not.toContain("hunter2-value");
  expect((await app.run("/secret set 9bad value")).commandOutput).toContain(
    "Invalid secret name",
  );
  expect((await app.run("/secret unset demo_token")).commandOutput).toBe(
    "Secret '$DEMO_TOKEN' unset.",
  );
  expect([...app.vault.values()]).not.toContain("hunter2-value");
  expect((await app.run("/secret unset demo_token")).commandOutput).toContain(
    "not found",
  );
}, 30_000);

test("/search, /fork and /recompile run on the app server", async () => {
  const origin = app.store.conversationId;
  await app.run("remember the zebra needle");
  await waitFor(
    () => !app.store.snapshot().turnActive,
    "Deterministic turn did not finish",
  );
  expect((await app.run("/search")).dialog).toEqual({
    kind: "search",
    query: "",
  });
  const found = await app.run("/search zebra");
  if (found.dialog?.kind !== "search") throw new Error("Search missing");
  const hit = found.dialog.results?.find((result) =>
    result.text.includes("zebra needle"),
  );
  expect(hit).toMatchObject({ agent_id: app.agent.id });

  const forked = await app.run("/fork Zebra branch");
  expect(forked.commandOutput).toBe(
    "Forked conversation (use /resume to switch back)",
  );
  await app.online();
  const forkId = app.store.conversationId;
  expect(forkId).not.toBe(origin);
  expect(await app.backend.retrieveConversation(forkId)).toMatchObject({
    summary: "Zebra branch",
  });

  if (!hit) throw new Error("Search hit missing");
  app.store.openSearchResult(hit);
  await app.online();
  expect(app.store.conversationId).toBe(origin);
  app.store.openSearchResult(hit);
  expect(app.store.snapshot().commandOutput).toBe(
    "Already on this conversation",
  );

  expect((await app.run("/recompile")).commandOutput).toContain(
    "Recompiled current agent and conversation.",
  );
}, 30_000);

test("/feedback opens a dialog and submits through the app server", async () => {
  expect((await app.run("/feedback")).dialog).toEqual({ kind: "feedback" });
  app.store.closeDialog();
  expect(
    (await app.run("/feedback the toolset picker works")).commandOutput,
  ).toContain("Feedback submitted!");
  expect(app.feedback).toEqual([
    expect.objectContaining({
      message: "the toolset picker works",
      submission_source: "slash_command",
      agent_id: app.agent.id,
    }),
  ]);
  expect((await app.run("/feedback")).error).toBeUndefined();
}, 30_000);

function virtualTerminal(store = app.store, columns = 100) {
  const terminal = new TuiVirtualTerminal(columns, 32);
  const tui = new TuiApp(store, {
    connectionMode: "remote",
    terminal,
    effortCycleEnabled: () => false,
  });
  tui.start();
  return {
    terminal,
    tui,
    press(...keys: string[]) {
      for (const key of keys) terminal.send(key);
    },
    type(text: string) {
      for (const character of text) terminal.send(character);
    },
    async screen() {
      tui.tui.renderNow(true);
      return (await terminal.viewport()).join("\n");
    },
  };
}

async function hookSettings(
  predicate: (
    dialog: Extract<
      NonNullable<ReturnType<TerminalSession["snapshot"]>["dialog"]>,
      { kind: "hooks" }
    >,
  ) => boolean,
) {
  await waitFor(() => {
    const dialog = app.store.snapshot().dialog;
    return dialog?.kind === "hooks" && !dialog.busy && predicate(dialog);
  }, "Hook operation did not update the dialog");
}

test("the real terminal adds, disables and removes hooks in the listener workspace", async () => {
  const ui = virtualTerminal();
  const projectConfig = join(app.project, ".letta", "settings.json");
  try {
    await saveWorkspaceTrust(workspaceKey(app.project), true);
    await ui.tui.submit("/hooks");
    await hookSettings(
      (dialog) => !!dialog.settings && !dialog.settings.disabled,
    );
    ui.press("\x1b[B", "\r", "\r");
    ui.type("Bash");
    ui.press("\r");
    ui.type("printf hook-fixture");
    ui.press("\r", "\x1b[B", "\r");
    await hookSettings(
      (dialog) =>
        !!dialog.settings?.events.find(({ event }) => event === "PreToolUse")
          ?.hooks.length,
    );
    expect(JSON.parse(await readFile(projectConfig, "utf8")).hooks).toEqual({
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "printf hook-fixture" }],
        },
      ],
    });

    ui.press("\x1b[27u");
    await ui.screen();
    ui.press("\r");
    await hookSettings((dialog) => dialog.settings?.disabled === true);
    expect(
      JSON.parse(await readFile(join(app.mods, "..", "settings.json"), "utf8"))
        .hooks.disabled,
    ).toBe(true);
    ui.press("\r");
    await hookSettings((dialog) => dialog.settings?.disabled === false);

    ui.press("\x1b[B", "\r", "\x1b[B", "\r", "\x1b[B", "\r");
    await hookSettings(
      (dialog) =>
        dialog.event === "PreToolUse" &&
        dialog.settings?.events[0]?.hooks.length === 0,
    );
    expect(JSON.parse(await readFile(projectConfig, "utf8")).hooks).toEqual({});
  } finally {
    app.store.closeDialog();
    ui.tui.stop();
    await saveWorkspaceTrust(workspaceKey(app.project), false);
  }
}, 30_000);

test("/mods lists and manages an installed package and learns from a workspace candidate", async () => {
  const ui = virtualTerminal();
  const source = "lesson.ts";
  try {
    await writeFile(
      join(app.project, source),
      "export function activate() {}\n",
    );
    await ui.tui.submit(
      "/mods package lesson.ts --name terminal-fixture --out package",
    );
    const manifest = JSON.parse(
      await readFile(join(app.project, "package", "package.json"), "utf8"),
    );
    expect(manifest.letta.mods).toEqual(["mods/lesson.ts"]);
    installLocalManagedModPackage({
      modsRoot: app.mods,
      packageDirectory: join(app.project, "package"),
    });
    await ui.tui.submit("/mods list");
    expect(app.store.snapshot().commandOutput).toContain(
      "enabled  npm:terminal-fixture@",
    );
    await ui.tui.submit("/mods disable npm:terminal-fixture");
    await ui.tui.submit("/mods list");
    expect(app.store.snapshot().commandOutput).toContain(
      "disabled  npm:terminal-fixture@",
    );
    await ui.tui.submit("/mods enable npm:terminal-fixture");
    await ui.tui.submit("/mods remove npm:terminal-fixture");
    await ui.tui.submit("/mods list");
    expect(app.store.snapshot().commandOutput).not.toContain(
      "terminal-fixture",
    );

    await writeFile(
      join(app.project, "lesson.json"),
      JSON.stringify({
        name: "Terminal learning",
        objective: "Load a candidate mod",
        requirements: [],
        evaluation: {
          assertions: [{ type: "mod_loads", expectedLoadedCount: 1 }],
        },
      }),
    );
    await ui.tui.submit(
      "/mods learn --env lesson.json --candidate lesson.ts --out artifacts",
    );
    expect(app.store.snapshot().error).toBeUndefined();
    const report = JSON.parse(
      await readFile(join(app.project, "artifacts", "report.json"), "utf8"),
    );
    expect(report).toMatchObject({ passed: true, score: 1 });
    expect(await readFile(report.candidatePath, "utf8")).toContain(
      "function activate",
    );
    expect(await readdir(app.mods)).not.toContain(source);
  } finally {
    ui.tui.stop();
  }
}, 30_000);

test("/mods generate-env and /statusline load their skills on the server and custom panels follow terminal width", async () => {
  const ui = virtualTerminal();
  const modPath = join(app.mods, "terminal-status.ts");
  try {
    await ui.tui.submit("/mods generate-env evaluate a fixture");
    expect(app.modelInputs.at(-1)).toContain(
      '<skill-content name=\\"generating-mod-envs\\"',
    );
    expect(app.modelInputs.at(-1)).toContain("evaluate a fixture");

    await ui.tui.submit("/statusline show the current workspace");
    expect(app.modelInputs.at(-1)).toContain(
      '<skill-content name=\\"customizing-statusline\\"',
    );
    expect(app.modelInputs.at(-1)).toContain("show the current workspace");

    await writeFile(
      modPath,
      `export function activate(letta) {
      letta.ui.openPanel({
        id: "primary",
        order: 0,
        render: (ctx) => ctx.chalk.green("project width " + ctx.width + " " + ctx.workspace.cwd),
      });
      letta.ui.openPanel({ id: "extra", order: -1, render: () => "extra status" });
    }`,
    );
    await ui.tui.submit("/reload");
    await ui.screen();
    await waitFor(
      () => !!app.store.snapshot().statuslinePanels?.primary.length,
      "Custom panel did not arrive",
    );
    expect(await ui.screen()).toContain(`project width 100 ${app.project}`);
    expect(await ui.screen()).toContain("extra status");
    ui.terminal.resize(48, 22);
    await waitFor(
      () =>
        app.store
          .snapshot()
          .statuslinePanels?.primary[0]?.includes("width 48") === true,
      "Panel did not re-render for narrower width",
    );
    expect(await ui.screen()).toContain("project width 48");

    await unlink(modPath);
    await ui.tui.submit("/reload");
    await waitFor(
      () => !app.store.snapshot().statuslinePanels,
      "Removed panel did not disappear",
    );
    expect(await ui.screen()).not.toContain("extra status");
  } finally {
    ui.tui.stop();
  }
}, 30_000);

test("local reflection flags select recent, explicit and automatic transcripts through the app server", async () => {
  const agent = await app.backend.createAgent({ name: "Reflection test" });
  settingsManager.setMemfsEnabled(agent.id, true);
  await settingsManager.flush();
  const [recent, selected] = await Promise.all([
    app.backend.createConversation({ agent_id: agent.id }),
    app.backend.createConversation({ agent_id: agent.id }),
  ]);
  for (const [index, conversation] of [selected, recent].entries()) {
    const captured_at = new Date(Date.now() + index * 60_000).toISOString();
    await appendExternalTranscriptEntries(agent.id, conversation.id, [
      { kind: "user", text: "Always preserve user choices.", captured_at },
      {
        kind: "assistant",
        text: "I will preserve that preference.",
        captured_at,
        source_message_id: `assistant-${index}`,
      },
    ]);
  }
  const store = app.open(agent.id);
  const reading = store.connect();
  const ui = virtualTerminal(store);
  async function payload(command: string, field: string) {
    await ui.tui.submit(command);
    expect(store.snapshot().error).toBeUndefined();
    const output = store.snapshot().commandOutput ?? "";
    const path = output.slice(output.indexOf(field) + field.length);
    return JSON.parse(await readFile(path, "utf8"));
  }
  async function waitReflected(conversationId: string, expectedSteps = 1) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (
        (await getReflectionTranscriptState(agent.id, conversationId))
          .reflected_completed_steps >= expectedSteps
      )
        return;
      await Bun.sleep(50);
    }
    throw new Error("Reflection did not consume the selected transcript");
  }
  try {
    await waitFor(
      () => store.snapshot().status === "online",
      "Reflection session did not connect",
    );
    await ui.tui.submit("/reflect --recent 2 --auto");
    expect(store.snapshot().error).toContain("Use only one");
    const latest = await payload(
      '/reflect --recent 1 --instruction "Review preferences"',
      "Payload: ",
    );
    expect(latest.selection_policy).toEqual({ mode: "recent", limit: 1 });
    expect(latest.user_instruction).toBe("Review preferences");
    expect(
      latest.transcripts.map(
        (entry: { conversation_id: string }) => entry.conversation_id,
      ),
    ).toEqual([recent.id]);
    await waitReflected(recent.id);

    const explicit = await payload(
      `/dream --conversation ${selected.id} --conversation ${recent.id}`,
      "Payload: ",
    );
    expect(explicit.selection_policy).toEqual({
      mode: "explicit-conversations",
      conversation_ids: [selected.id, recent.id],
    });
    expect(
      explicit.transcripts.map(
        (entry: { conversation_id: string }) => entry.conversation_id,
      ),
    ).toEqual([selected.id, recent.id]);
    await waitReflected(selected.id);

    await appendExternalTranscriptEntries(agent.id, selected.id, [
      { kind: "user", text: "Remember my testing preference." },
      {
        kind: "assistant",
        text: "Run the integration suite.",
        source_message_id: "assistant-new",
      },
      { kind: "user", text: "Use the isolated workspace." },
      {
        kind: "assistant",
        text: "I will use the isolated workspace.",
        source_message_id: "assistant-latest",
      },
    ]);
    const candidateSet = await payload(
      '/reflect --auto --instruction "Focus on testing"',
      "Candidates: ",
    );
    expect(candidateSet.user_instruction).toBe("Focus on testing");
    expect(candidateSet.candidates).toContainEqual(
      expect.objectContaining({
        conversation_id: selected.id,
        has_unreflected_content: true,
      }),
    );
    await waitReflected(selected.id, 3);
  } finally {
    ui.tui.stop();
    store.close();
    await reading;
  }
}, 45_000);

test("Esc before the first model delta settles through the app-server abort acknowledgement", async () => {
  const ui = virtualTerminal();
  const turn = app.holdNextTurn();
  try {
    await ui.tui.submit("Hold this turn before the first model delta");
    await turn.entered;
    expect(app.store.snapshot().turnActive).toBe(true);
    ui.press("\x1b[27u");
    await waitFor(
      () => !app.store.snapshot().turnActive,
      "Early interrupt did not settle",
    );
    expect(app.store.snapshot().activity).toBeUndefined();
  } finally {
    turn.release();
    ui.tui.stop();
  }
}, 30_000);

test("exit still accepts trailing arguments", async () => {
  expect((await app.run("/exit now")).exitMessage).toBe("See ya!");
});
