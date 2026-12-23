import { expect, test } from "bun:test";
import WebSocket from "ws";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { safeSocketSend } from "@/websocket/listener/socket-send";
import { handleTaskControlCommand } from "./task-control";

const runtime = { agent_id: "agent-parent", conversation_id: "conv-parent" };

test.each([
  {
    command: {
      type: "launch_subagent" as const,
      args: { prompt: "Do the work", description: "Child task" },
    },
    response: { type: "launch_subagent_response" },
  },
  {
    command: {
      type: "subagent_message" as const,
      agent_id: "agent-child",
      message: "Continue",
    },
    response: { type: "subagent_message_response" },
  },
  {
    command: { type: "subagent_stop" as const, agent_id: "agent-child" },
    response: {
      type: "subagent_stop_response",
      agent_id: "agent-child",
      stopped: false,
    },
  },
])(
  "replies to $command.type when runtime creation throws",
  async ({ command, response }) => {
    const frames: unknown[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send(data: string) {
        frames.push(JSON.parse(data));
      },
    } as unknown as WebSocket;
    const tasks: Promise<void>[] = [];
    await handleTaskControlCommand(
      { ...command, request_id: "request-1", runtime },
      {
        runtime: createRuntime(),
        socket,
        getOrCreateScopedRuntime() {
          throw new Error("Runtime creation failed");
        },
        runDetachedListenerTask: (_name, task) => tasks.push(task()),
        safeSocketSend,
      },
    );
    await Promise.all(tasks);
    expect(frames).toMatchObject([
      {
        ...response,
        request_id: "request-1",
        runtime,
        success: false,
        error: "Runtime creation failed",
      },
    ]);
  },
);
