import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import {
  configureClientSkillsBaselineStoreForTests,
  conversationStateFile,
} from "@/agent/client-skills-baseline-store";
import * as memoryPostTurnSync from "@/agent/memory-post-turn-sync";
import { getAllSubagentConfigs } from "@/agent/subagents";
import { forkParentConversation } from "@/agent/subagents/fork-conversation";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { settingsManager } from "@/settings-manager";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import {
  __testOverrideLocalSecretStorage,
  clearSecretsCache,
} from "@/utils/secrets-store";
import {
  deleteVariableOnServer,
  setVariableOnServer,
} from "@/utils/variables-store";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { getConversationRuntimeKey } from "./scope";
import { handleIncomingMessage } from "./turn";

let root: string;
let restoreEnv: () => void;
let backend: LocalBackend;
let agentId: string;
let secretNames: string[];
let contextIds: string[] | null;
let cloneIds: boolean;
let failSend: boolean;
let vaultAvailable: boolean;
let requests: string[];
let restores: Array<{ mockRestore(): void }>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "reconnect-reminders-"));
  restoreEnv = isolateAmbientLettaTestEnv({
    LETTA_LOCAL_BACKEND_DIR: join(root, "backend"),
  });
  configureClientSkillsBaselineStoreForTests({ rootDir: join(root, "state") });
  backend = new LocalBackend({
    storageDir: join(root, "backend"),
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  __testSetBackend(backend);
  secretNames = ["FIRST_KEY"];
  contextIds = ["message-system", "message-first"];
  cloneIds = false;
  failSend = false;
  requests = [];
  vaultAvailable = true;
  __testOverrideLocalSecretStorage({
    get: async (name) => {
      if (!vaultAvailable) throw new Error("vault unavailable");
      return name.endsWith(":index")
        ? JSON.stringify(secretNames)
        : "fixture-value";
    },
    set: async () => {},
    delete: async () => true,
  });
  await settingsManager.initialize();
  const agent = await backend.createAgent({
    name: "Reconnect",
    model: "anthropic/claude-sonnet-4-6",
  });
  agentId = agent.id;
  await setVariableOnServer("REGION", "west", agentId);
  settingsManager.setMemfsEnabled(agentId, false);
  const retrieve = backend.retrieveConversation.bind(backend);
  restores = [
    spyOn(
      memoryPostTurnSync,
      "syncAttachedRepositoriesAfterTurn",
    ).mockResolvedValue([]),
    spyOn(settingsManager, "getMcpServers").mockReturnValue([
      { name: "fixture-server", transport: "http", url: "https://example.com" },
    ] as unknown as ReturnType<typeof settingsManager.getMcpServers>),
    spyOn(backend, "retrieveConversation").mockImplementation(
      async (...args) =>
        ({
          ...(await retrieve(...args)),
          in_context_message_ids: cloneIds
            ? contextIds?.map((id) => `${args[0]}-${id}`)
            : contextIds,
        }) as Awaited<ReturnType<typeof retrieve>>,
    ),
    spyOn(backend, "createConversationMessageStream").mockImplementation(
      async (_conversationId, body) => {
        if (failSend) throw new Error("send rejected");
        requests.push(JSON.stringify(body.messages));
        return {
          controller: new AbortController(),
          async *[Symbol.asyncIterator]() {
            yield {
              run_id: "run-fixture",
              seq_id: 1,
              message_type: "stop_reason",
              stop_reason: "end_turn",
            };
          },
        } as unknown as Stream<LettaStreamingResponse>;
      },
    ),
  ];
});

afterEach(async () => {
  for (const spy of restores) spy.mockRestore();
  __testOverrideLocalSecretStorage(null);
  clearSecretsCache(agentId);
  __testSetBackend(null);
  configureClientSkillsBaselineStoreForTests(undefined);
  restoreEnv();
  await rm(root, { recursive: true, force: true });
});

const SECTIONS = {
  agent: /providing information about you/,
  variables: /\$REGION|agent variables were updated/,
  secrets: /secrets are set on your agent|agent secrets were updated/,
  mcp: /MCP servers with available tools/,
  session: /## Device Information/,
};
const ALL = Object.keys(SECTIONS);

async function newConversation(): Promise<string> {
  return (await backend.createConversation({ agent_id: agentId })).id;
}

function connect(conversationId: string, cwd = root) {
  clearSecretsCache(agentId);
  const listener = createRuntime();
  listener.bootWorkingDirectory = cwd;
  const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
  return async (): Promise<string[]> => {
    const sent = requests.length;
    await handleIncomingMessage(
      {
        type: "message",
        agentId,
        conversationId,
        messages: [{ role: "user", content: "Continue." }],
      },
      { kind: "local", bufferedAmount: 0, isOpen: () => true, send: () => {} },
      runtime,
    );
    const text = requests.slice(sent).join("");
    return Object.entries(SECTIONS)
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name);
  };
}

test("a reconnect re-sends only the reminder sections that changed", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  expect(await connect(conversationId)()).toEqual([]);

  await setVariableOnServer("REGION", "east", agentId);
  expect(await connect(conversationId)()).toEqual(["variables"]);
  expect(await connect(conversationId)()).toEqual([]);

  secretNames = ["FIRST_KEY", "SECOND_KEY"];
  expect(await connect(conversationId)()).toEqual(["secrets"]);
  expect(await connect(conversationId)()).toEqual([]);

  await backend.updateAgent(agentId, { name: "Renamed" });
  expect(await connect(conversationId)()).toEqual(["agent"]);
  expect(await connect(await newConversation())()).toEqual(ALL);
});

test("removing the last variable is reported once across reconnects", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  await deleteVariableOnServer("REGION", agentId);
  expect(await connect(conversationId)()).toEqual(["variables"]);
  expect(await connect(conversationId)()).toEqual([]);
});

test("a v1 file without a variables key preserves the other sections", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  const scope = getConversationRuntimeKey(agentId, conversationId);
  const path = conversationStateFile(backend, "delivered-reminders", scope);
  if (!path) throw new Error("Missing reminder state path");
  const saved = JSON.parse(await readFile(path, "utf8"));
  expect(saved.variablesKey).not.toContain("west");
  delete saved.variablesKey;
  await writeFile(path, JSON.stringify(saved));

  expect(await connect(conversationId)()).toEqual(["variables"]);
  expect(await connect(conversationId)()).toEqual([]);
});

test("a compaction re-sends every section, whether or not the listener was connected", async () => {
  const conversationId = await newConversation();
  const turn = connect(conversationId);
  expect(await turn()).toEqual(ALL);
  contextIds = ["message-system", "message-summary-online"];
  expect(await turn()).toEqual(ALL);
  expect(await connect(conversationId)()).toEqual([]);

  contextIds = ["message-system", "message-summary-offline"];
  expect(await connect(conversationId)()).toEqual(ALL);
});

test("sections are re-sent when the current context cannot be verified", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  contextIds = null;
  expect(await connect(conversationId)()).toEqual(ALL);
});

test("reminders from a rejected send are not remembered after a reconnect", async () => {
  const conversationId = await newConversation();
  const turn = connect(conversationId);
  failSend = true;
  expect(await turn()).toEqual([]);
  failSend = false;
  await turn();
  expect(await connect(conversationId)()).toEqual(ALL);
});

test("an unreadable vault on reconnect does not report the secrets as removed", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  vaultAvailable = false;
  expect(await connect(conversationId)()).toEqual([]);
  vaultAvailable = true;
  expect(await connect(conversationId)()).toEqual([]);

  secretNames = [];
  expect(await connect(conversationId)()).toEqual(["secrets"]);
});

test("a reconnect ignores elapsed time but reports a new directory or version once", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  const { setSystemTime } = await import("bun:test");
  try {
    setSystemTime(new Date(Date.now() + 5 * 60_000));
    expect(await connect(conversationId)()).toEqual([]);
  } finally {
    setSystemTime();
  }

  const cwd = join(root, "state");
  expect(await connect(conversationId, cwd)()).toEqual(["session"]);
  expect(await connect(conversationId, cwd)()).toEqual([]);

  const version = await import("@/version");
  restores.push(spyOn(version, "getVersion").mockReturnValue("1.2.3-test"));
  expect(await connect(conversationId, cwd)()).toEqual(["session"]);
  expect(await connect(conversationId, cwd)()).toEqual([]);
});

test("a v1 file without a session key refreshes only the device information", async () => {
  const conversationId = await newConversation();
  expect(await connect(conversationId)()).toEqual(ALL);
  const scope = getConversationRuntimeKey(agentId, conversationId);
  const path = conversationStateFile(backend, "delivered-reminders", scope);
  if (!path) throw new Error("Missing reminder state path");
  const saved = JSON.parse(await readFile(path, "utf8"));
  expect(saved.sessionContextKey).toMatch(/^[a-f0-9]{64}$/);
  delete saved.sessionContextKey;
  await writeFile(path, JSON.stringify(saved));

  expect(await connect(conversationId)()).toEqual(["session"]);
  expect(await connect(conversationId)()).toEqual([]);
});

async function fork(parentConversationId: string) {
  const config = (await getAllSubagentConfigs(root)).fork;
  if (!config) throw new Error("Missing fork config");
  const child = await forkParentConversation(
    { backend, parentAgentId: agentId, parentConversationId, config },
    { resolveModelOverride: async () => null },
  );
  return child.id;
}

test("a fork inherits delivered sections and refreshes them after compaction", async () => {
  const parent = await newConversation();
  expect(await connect(parent)()).toEqual(ALL);

  const child = await fork(parent);
  contextIds = ["message-fork-system", "message-first"];
  const turn = connect(child);
  expect(await turn()).toEqual([]);
  expect(requests.at(-1)).toContain(child);

  contextIds = ["message-fork-system", "message-summary"];
  expect(await turn()).toEqual(ALL);
});

test("a fork compares current metadata and environment with its own snapshot", async () => {
  cloneIds = true;
  const parent = await newConversation();
  expect(await connect(parent)()).toEqual(ALL);
  const child = await fork(parent);
  secretNames.push("SECOND_KEY");
  await backend.updateAgent(agentId, { name: "Renamed" });
  const cwd = join(root, "state");
  expect(await connect(child, cwd)()).toEqual(["agent", "secrets", "session"]);
  expect(await connect(parent)()).toEqual(["agent", "secrets"]);
});

test("a fork with a different first context message sends all sections", async () => {
  const parent = await newConversation();
  expect(await connect(parent)()).toEqual(ALL);
  const child = await fork(parent);
  contextIds = ["message-fork-system", "message-summary"];
  expect(await connect(child)()).toEqual(ALL);
});

test("a fork cannot inherit a rejected parent send", async () => {
  const parent = await newConversation();
  failSend = true;
  await connect(parent)();
  failSend = false;
  expect(await connect(await fork(parent))()).toEqual(ALL);
});
