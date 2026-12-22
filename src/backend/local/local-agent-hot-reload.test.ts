import { describe, expect, test } from "bun:test";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localConversationKey } from "./local-conversation-key";
import { LocalStore } from "./local-store";
import type { LocalAgentRecord } from "./local-types";

interface AgentFixture {
  agentId: string;
  agentFile: string;
  storageDir: string;
  store: LocalStore;
}

function createStore(storageDir: string): LocalStore {
  return new LocalStore("agent-local-default", {
    storageDir,
    seedDefaultAgent: false,
    strictAgentAccess: true,
    strictConversationAccess: true,
  });
}

async function createAgentFixture(): Promise<AgentFixture> {
  const storageDir = await mkdtemp(join(tmpdir(), "local-agent-hot-reload-"));
  const store = createStore(storageDir);
  const agent = store.createAgent({ name: "Reload target" } as never);
  const agentsDir = join(storageDir, "agents");
  const agentFiles = (await readdir(agentsDir)).filter((file) =>
    file.endsWith(".json"),
  );
  expect(agentFiles).toHaveLength(1);
  const agentFile = agentFiles[0];
  if (!agentFile) throw new Error("Expected one persisted agent record");
  return {
    agentId: agent.id,
    agentFile: join(agentsDir, agentFile),
    storageDir,
    store,
  };
}

async function readAgentRecord(agentFile: string): Promise<LocalAgentRecord> {
  return JSON.parse(await readFile(agentFile, "utf8")) as LocalAgentRecord;
}

async function writeChangedAgentFile(
  agentFile: string,
  contents: string,
): Promise<void> {
  const previousMtimeMs = (await stat(agentFile)).mtimeMs;
  await writeFile(agentFile, contents);
  const changedAt = new Date(Math.ceil(previousMtimeMs) + 2_000);
  await utimes(agentFile, changedAt, changedAt);
}

async function patchAgentFile(
  agentFile: string,
  patch: (record: LocalAgentRecord) => LocalAgentRecord,
): Promise<LocalAgentRecord> {
  const updated = patch(await readAgentRecord(agentFile));
  await writeChangedAgentFile(
    agentFile,
    `${JSON.stringify(updated, null, 2)}\n`,
  );
  return updated;
}

describe("local agent hot-reload", () => {
  test("open readers retain complete records across agent and conversation updates", async () => {
    const { agentId, agentFile, storageDir, store } =
      await createAgentFixture();
    try {
      const conversation = store.createConversation({ agent_id: agentId });
      const root = join(storageDir, "conversations");
      const key = localConversationKey(conversation.id, agentId);
      const dir = Buffer.from(key).toString("base64url");
      const paths = [agentFile, join(root, dir, "conversation.json")];
      for (const path of paths) {
        const before = await readFile(path, "utf8");
        const reader =
          process.platform === "win32" ? undefined : await open(path, "r");
        try {
          if (path === agentFile) {
            store.updateAgent(agentId, { description: "replacement text" });
          } else {
            store.updateConversation(conversation.id, {
              summary: "replacement text",
            });
          }
          if (reader) expect(await reader.readFile("utf8")).toBe(before);
          expect(await readFile(path, "utf8")).toContain("replacement text");
        } finally {
          await reader?.close();
        }
      }
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("refreshes the agent record used to start turns", async () => {
    const fixture = await createAgentFixture();
    try {
      await patchAgentFile(fixture.agentFile, (record) => ({
        ...record,
        model_settings: {
          ...record.model_settings,
          max_tokens: 32_000,
        },
      }));

      expect(
        fixture.store.retrieveAgentRecord(fixture.agentId).model_settings,
      ).toMatchObject({ max_tokens: 32_000 });
    } finally {
      await rm(fixture.storageDir, { recursive: true, force: true });
    }
  });

  test("preserves external edits when an API update writes the agent", async () => {
    const fixture = await createAgentFixture();
    try {
      await patchAgentFile(fixture.agentFile, (record) => ({
        ...record,
        system: "Externally edited system prompt",
        model_settings: {
          ...record.model_settings,
          context_window_limit: 96_000,
        },
      }));

      const updated = fixture.store.updateAgent(fixture.agentId, {
        name: "API rename",
      } as never);
      expect(updated).toMatchObject({
        name: "API rename",
        system: "Externally edited system prompt",
        context_window_limit: 96_000,
        model_settings: { context_window_limit: 96_000 },
      });
      expect(await readAgentRecord(fixture.agentFile)).toMatchObject({
        name: "API rename",
        system: "Externally edited system prompt",
        model_settings: { context_window_limit: 96_000 },
      });
    } finally {
      await rm(fixture.storageDir, { recursive: true, force: true });
    }
  });

  test("keeps the cached record through malformed or missing files", async () => {
    const fixture = await createAgentFixture();
    try {
      const original = await readAgentRecord(fixture.agentFile);
      await writeChangedAgentFile(fixture.agentFile, "{ invalid json");
      expect(fixture.store.retrieveAgent(fixture.agentId).name).toBe(
        "Reload target",
      );

      const recovered = {
        ...original,
        name: "Recovered record",
      };
      await writeChangedAgentFile(
        fixture.agentFile,
        `${JSON.stringify(recovered, null, 2)}\n`,
      );
      expect(fixture.store.retrieveAgent(fixture.agentId).name).toBe(
        "Recovered record",
      );

      await rm(fixture.agentFile);
      expect(fixture.store.retrieveAgent(fixture.agentId).name).toBe(
        "Recovered record",
      );
    } finally {
      await rm(fixture.storageDir, { recursive: true, force: true });
    }
  });
});
