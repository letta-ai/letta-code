import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  AppServerClient,
  type AppServerSocketConstructor,
} from "@/app-server-client";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local";
import { settingsManager } from "@/settings-manager";
import { type AppServerHandle, startAppServer } from "./app-server";
import { getActiveRuntime } from "./listener/runtime";

async function waitForCount(
  read: () => number | undefined | Promise<number>,
  expected: number,
) {
  const deadline = Date.now() + 5_000;
  while ((await read()) !== expected && Date.now() < deadline)
    await Bun.sleep(10);
  expect(await read()).toBe(expected);
}

test("accepted input finishes offline and a retry only runs in a different conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "accepted-input-"));
  const backend = new LocalBackend({
    storageDir: dir,
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stream = backend.createConversationMessageStream.bind(backend);
  const sends = spyOn(
    backend,
    "createConversationMessageStream",
  ).mockImplementation(async (...args) => {
    await blocked;
    return stream(...args);
  });
  let server: AppServerHandle | undefined;
  let client: AppServerClient | undefined;
  try {
    __testSetBackend(backend);
    await settingsManager.initialize();
    const agent = await backend.createAgent({
      name: "Disconnect test",
      model: "anthropic/claude-sonnet-4-6",
    });
    settingsManager.setMemfsEnabled(agent.id, false);
    server = await startAppServer({ listen: "ws://127.0.0.1:0" });
    const options = {
      url: server.controlUrl,
      WebSocket: WebSocket as unknown as AppServerSocketConstructor,
    };
    client = await new AppServerClient(options).connect();
    const start = await client.runtimeStart({
      agent_id: agent.id,
      create_conversation: { body: {} },
      recover_approvals: false,
    });
    const runtime = start.runtime;
    if (!runtime) throw new Error("Runtime missing");
    const payload = {
      kind: "create_message" as const,
      messages: [
        {
          role: "user" as const,
          content: "ping",
          client_message_id: "cm-accepted-disconnect",
        },
      ],
    };
    expect(await client.submitInput({ runtime, payload })).toMatchObject({
      accepted: true,
    });
    client.close();
    await waitForCount(() => getActiveRuntime()?.connections.size, 0);
    release();
    const replies = async (id: string) => {
      const page = await backend.listConversationMessages(id, {
        agent_id: agent.id,
      });
      return page
        .getPaginatedItems()
        .filter((message) => message.message_type === "assistant_message")
        .length;
    };
    await waitForCount(() => replies(runtime.conversation_id), 1);
    client = await new AppServerClient(options).connect();
    await client.runtimeStart({
      agent_id: agent.id,
      conversation_id: runtime.conversation_id,
      recover_approvals: false,
    });
    expect(await client.submitInput({ runtime, payload })).toMatchObject({
      accepted: true,
    });
    const other = (
      await client.runtimeStart({
        agent_id: agent.id,
        create_conversation: { body: {} },
        recover_approvals: false,
      })
    ).runtime;
    if (!other) throw new Error("Second runtime missing");
    expect(await client.submitInput({ runtime: other, payload })).toMatchObject(
      { accepted: true },
    );
    await waitForCount(() => replies(other.conversation_id), 1);
    expect(sends).toHaveBeenCalledTimes(2);
  } finally {
    release();
    client?.close();
    await server?.close();
    sends.mockRestore();
    __testSetBackend(null);
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
