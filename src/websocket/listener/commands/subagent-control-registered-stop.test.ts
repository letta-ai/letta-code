import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  clearAllSubagents,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import {
  clearNativeSessionOwnersForTests,
  persistNativeSessionOwner,
} from "@/tools/impl/native-session-owner";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createConversationRuntime } from "@/websocket/listener/runtime";
import { isSubagentStopCommand } from "@/websocket/listener/subagent-protocol-inbound";
import { handleSubagentStopCommand } from "./subagent-control";

afterEach(() => {
  clearAllSubagents();
  backgroundTasks.clear();
  clearNativeSessionOwnersForTests();
});

test("stops a registered worker only on its owning device and conversation", async () => {
  const sessionId = randomUUID();
  const agentId = `claude_${sessionId}`;
  const runtime = { agent_id: "agent-a", conversation_id: "conv-a" };
  const owner = {
    agentId: runtime.agent_id,
    conversationId: runtime.conversation_id,
  };
  persistNativeSessionOwner("claude_code", sessionId, owner);
  registerSubagent("child", "claude-code", "Work", "call", true, false, owner);
  updateSubagent("child", { agentId, status: "running" });
  const abortController = new AbortController();
  backgroundTasks.set("task", {
    description: "Work",
    subagentType: "claude-code",
    subagentId: "child",
    status: "running",
    startTime: new Date(),
    outputFile: "/tmp/out",
    abortController,
    completion: Promise.resolve(),
  });
  const command = {
    type: "subagent_stop" as const,
    request_id: randomUUID(),
    runtime,
    agent_id: agentId,
    worker_session_id: `${agentId}@laptop`,
  };
  expect(isSubagentStopCommand(command)).toBe(true);
  expect(isSubagentStopCommand({ ...command, worker_session_id: " " })).toBe(
    false,
  );
  expect(isSubagentStopCommand({ ...command, conversation: runtime })).toBe(
    false,
  );
  for (const [conversationId, deviceId] of [
    ["conv-b", "laptop"],
    ["conv-a", "desktop"],
  ] as const) {
    const parent = createConversationRuntime(
      createRuntime(),
      owner.agentId,
      conversationId,
    );
    const response = await handleSubagentStopCommand(
      { ...command, runtime: { ...runtime, conversation_id: conversationId } },
      parent,
      deviceId,
    );
    expect(response).toMatchObject({ success: false, stopped: false });
    expect(abortController.signal.aborted).toBe(false);
  }
  const parent = createConversationRuntime(
    createRuntime(),
    owner.agentId,
    owner.conversationId,
  );
  expect(
    await handleSubagentStopCommand(command, parent, "laptop"),
  ).toMatchObject({
    success: true,
    stopped: true,
  });
  expect(abortController.signal.aborted).toBe(true);
  backgroundTasks.clear();
  clearAllSubagents();
  expect(
    await handleSubagentStopCommand(
      { ...command, worker_session_id: sessionId },
      parent,
      "laptop",
    ),
  ).toMatchObject({ success: true, stopped: false });
});
