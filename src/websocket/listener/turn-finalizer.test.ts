import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as memorySync from "@/agent/memory-post-turn-sync";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { settingsManager } from "@/settings-manager";
import { autoBackgroundClientTool } from "@/tools/client-tool-background";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import {
  getExecutionContextById,
  releaseToolExecutionContext,
} from "@/tools/manager";
import * as toolset from "@/tools/toolset";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { LocalListenerTransport } from "./transport";
import { handleIncomingMessage } from "./turn";

test("completed listener turns release their contexts after the last background tool finishes", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "listener-context-"));
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
  const sync = spyOn(
    memorySync,
    "syncAttachedRepositoriesAfterTurn",
  ).mockResolvedValue([]);
  const prepare = toolset.prepareToolExecutionContextForScope;
  const capture = spyOn(toolset, "prepareToolExecutionContextForScope");
  const holder = () => ({
    operation: Promise.withResolvers<{
      status: "success";
      toolReturn: string;
    }>(),
    notified: Promise.withResolvers<void>(),
  });
  const holders = [holder(), holder()] as const;
  const taskIds: string[] = [];
  const ids: string[] = [];
  try {
    __testSetBackend(backend);
    await settingsManager.initialize();
    const agent = await backend.createAgent({
      name: "Context lifetime",
      model: "anthropic/claude-sonnet-4-6",
    });
    const conversationId = "default";
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      agent.id,
      conversationId,
    );
    capture.mockImplementation(async (params) => {
      const prepared = await prepare(params);
      const id = prepared.preparedToolContext.contextId;
      ids.push(id);
      const context = getExecutionContextById(id);
      if (!context) throw new Error("Expected a prepared context");
      if (ids.length === 2) {
        for (const holder of holders) {
          const receipt = await autoBackgroundClientTool(
            "Read",
            holder.operation.promise,
            {
              runtimeScope: context.runtimeContext,
              yieldMs: 1,
              enqueue: () => holder.notified.resolve(),
            },
          );
          const taskId = String(receipt.toolReturn).match(
            /task ID: (\S+)/,
          )?.[1];
          if (!taskId) throw new Error("Expected a background task");
          taskIds.push(taskId);
        }
      }
      return prepared;
    });
    for (const text of ["first", "second"]) {
      await handleIncomingMessage(
        {
          type: "message",
          agentId: agent.id,
          conversationId,
          messages: [{ role: "user", content: text, client_message_id: text }],
        },
        new LocalListenerTransport(),
        runtime,
      );
      expect(runtime.lastStopReason).toBe("end_turn");
    }
    const [first, second] = ids;
    if (!first || !second) throw new Error("Missing turn contexts");
    expect(getExecutionContextById(first)).toBeUndefined();
    expect(
      getExecutionContextById(
        second,
      )?.runtimeContext.resolveClientMessageIds?.(),
    ).toEqual(["second"]);
    holders[0].operation.resolve({ status: "success", toolReturn: "done" });
    await holders[0].notified.promise;
    expect(getExecutionContextById(second)).toBeDefined();
    holders[1].operation.resolve({ status: "success", toolReturn: "done" });
    await holders[1].notified.promise;
    expect(getExecutionContextById(second)).toBeUndefined();
  } finally {
    capture.mockRestore();
    sync.mockRestore();
    for (const holder of holders)
      holder.operation.resolve({ status: "success", toolReturn: "done" });
    for (const [index, taskId] of taskIds.entries()) {
      await holders[index]?.notified.promise;
      clearBackgroundProcessCleanup(taskId);
      const file = backgroundProcesses.get(taskId)?.outputFile;
      if (file) await rm(file, { force: true });
      backgroundProcesses.delete(taskId);
    }
    for (const id of ids) releaseToolExecutionContext(id);
    __testSetBackend(null);
    await rm(storageDir, { recursive: true, force: true });
  }
});
