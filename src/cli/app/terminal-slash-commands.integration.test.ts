import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { TerminalSession } from "@/cli/app/terminal-session";
import { settingsManager } from "@/settings-manager";
import { waitFor } from "@/test-utils/listener-auth-fixture";
import { removeTestDir } from "@/test-utils/test-fs";
import { __testOverrideLocalSecretStorage } from "@/utils/secrets-store";
import { startAppServer } from "@/websocket/app-server";

async function journalSealed(directory: string) {
  const files = (await readdir(directory, { recursive: true })).map(String);
  return files
    .filter((file) => /owner-\d+$/.test(file))
    .every((file) => files.includes(`${file}.sealed`));
}

async function harness() {
  mock.restore();
  const directory = await mkdtemp(join(tmpdir(), "terminal-commands-"));
  const previous = {
    config: process.env.LETTA_CONFIG_DIR,
    baseUrl: process.env.LETTA_BASE_URL,
    fetch: globalThis.fetch,
  };
  process.env.LETTA_CONFIG_DIR = directory;
  process.env.LETTA_BASE_URL = "https://example.invalid";
  await settingsManager.reset();
  await settingsManager.initialize();
  const backend = new LocalBackend({
    storageDir: join(directory, "backend"),
    executionMode: "deterministic",
    memfsEnabled: false,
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
      return previous.fetch(input, init);
    feedback.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const agent = await backend.createAgent({ name: "Command test" });
  const server = await startAppServer({
    listen: "ws://127.0.0.1:0",
    startProcessServices: false,
  });
  const client = new LettaAgentClient({
    backend: "remote",
    url: server.controlUrl,
  });
  const store = new TerminalSession(
    (canUseTool, target) =>
      client.resumeSession(target ?? agent.id, { canUseTool }),
    client,
  );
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
      globalThis.fetch = previous.fetch;
      __testOverrideLocalSecretStorage(null);
      __testSetBackend(null);
      clearAvailableModelsCache();
      for (const [key, value] of [
        ["LETTA_CONFIG_DIR", previous.config],
        ["LETTA_BASE_URL", previous.baseUrl],
      ] as const) {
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
  expect((await app.run("/exit now")).exitMessage).toBe("See ya!");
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
