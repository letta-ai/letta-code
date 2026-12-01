import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { AppServerClient } from "@/app-server-client";
import { __testSetBackend, type Backend } from "@/backend/backend";
import { handleAgentConversationManagementCommand } from "./commands/agents-conversations";
import {
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { deleteConversationFromListener } from "./conversation-delete";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { parseServerMessage } from "./protocol-inbound";
import type { StartListenerOptions } from "./types";

test("reserves the conversation through deletion and preserves subscriptions on failure", async () => {
  const listener = createRuntime();
  const target = getOrCreateScopedRuntime(listener, "agent", "first");
  const sibling = getOrCreateScopedRuntime(listener, "agent", "second");
  const socket = { readyState: 1 } as WebSocket;
  const conn = openListenerConnection({
    runtime: listener,
    connectionId: "viewer",
    writer: socket,
    options: { connectionId: "viewer" } as StartListenerOptions,
  });
  for (const conversation_id of ["first", "second"])
    subscribeListenerConnection(listener, conn.id, {
      agent_id: "agent",
      conversation_id,
    });
  let fail = true;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const backend = {
    async deleteConversation() {
      await gate;
      if (fail) throw new Error("backend unavailable");
    },
  };
  const deleting = deleteConversationFromListener(backend, "first", listener);
  expect(() => getOrCreateScopedRuntime(listener, "agent", "first")).toThrow(
    "deletion is in progress",
  );
  await expect(
    deleteConversationFromListener(backend, "first", listener),
  ).rejects.toThrow("deletion is in progress");
  finish();
  await expect(deleting).rejects.toThrow("backend unavailable");
  expect(getOrCreateScopedRuntime(listener, "agent", "first")).toBe(target);
  expect(conn.subscriptions.has(target.key)).toBe(true);
  fail = false;
  await deleteConversationFromListener(backend, "first", listener);
  expect(listener.connections.get(conn.id)).toBe(conn);
  expect(conn.subscriptions).toEqual(new Set([sibling.key]));
  expect(listener.connectionIdsByRuntimeKey.has(target.key)).toBe(false);
  expect(listener.conversationRuntimes.has(target.key)).toBe(false);
});

test("client and handler correlate delete success and failure over the protocol", async () => {
  const deleted: string[] = [];
  __testSetBackend({
    async deleteConversation(id: string) {
      deleted.push(id);
    },
  } as Backend);
  class Socket extends EventEmitter {
    constructor(_url: string) {
      super();
    }
    readyState = 1;
    close() {}
    send(data: string) {
      const command = parseServerMessage(Buffer.from(data));
      if (command?.type !== "conversation_delete")
        throw Error("invalid command");
      void handleAgentConversationManagementCommand(
        command,
        this as unknown as WebSocket,
        (_socket, response) => {
          this.emit("message", JSON.stringify(response));
          return true;
        },
      );
    }
  }
  const client = new AppServerClient({
    url: "ws://localhost",
    WebSocket: Socket,
  });
  try {
    for (const invalid of [
      { request_id: "", conversation_id: "id" },
      { request_id: "r", conversation_id: " " },
      { request_id: "r" },
    ]) {
      expect(
        parseServerMessage(
          Buffer.from(
            JSON.stringify({ type: "conversation_delete", ...invalid }),
          ),
        ),
      ).toBeNull();
    }
    expect(
      await client.conversationDelete({
        conversation_id: "named",
        request_id: "request",
      }),
    ).toMatchObject({
      type: "conversation_delete_response",
      request_id: "request",
      success: true,
      conversation_id: "named",
    });
    expect(
      await client.conversationDelete({ conversation_id: "default" }),
    ).toMatchObject({
      success: false,
      error: "Cannot delete the default conversation",
    });
    expect(deleted).toEqual(["named"]);
  } finally {
    client.close();
    __testSetBackend(null);
  }
});
