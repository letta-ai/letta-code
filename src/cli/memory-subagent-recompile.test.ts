import { beforeEach, describe, expect, mock, test } from "bun:test";
import { handleMemorySubagentCompletion } from "@/cli/helpers/memory-subagent-completion";

const recompileAgentSystemPromptMock = mock(
  (_conversationId: string, _agentId: string, _dryRun?: boolean) =>
    Promise.resolve("compiled-system-prompt"),
);

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("memory subagent recompile handling", () => {
  beforeEach(() => {
    recompileAgentSystemPromptMock.mockReset();
    recompileAgentSystemPromptMock.mockImplementation(
      (_conversationId: string, _agentId: string, _dryRun?: boolean) =>
        Promise.resolve("compiled-system-prompt"),
    );
  });

  test("queues a trailing recompile when later completions land mid-flight", async () => {
    const firstDeferred = createDeferred<string>();
    const secondDeferred = createDeferred<string>();
    recompileAgentSystemPromptMock
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);

    const recompileByConversation = new Map<string, Promise<void>>();
    const recompileQueuedByConversation = new Set<string>();
    const deps = {
      recompileByConversation,
      recompileQueuedByConversation,
      recompileAgentSystemPromptImpl: recompileAgentSystemPromptMock,
    };

    const first = handleMemorySubagentCompletion(
      {
        agentId: "agent-shared",
        conversationId: "conv-shared",
        subagentType: "reflection",
        success: true,
      },
      deps,
    );
    const second = handleMemorySubagentCompletion(
      {
        agentId: "agent-shared",
        conversationId: "conv-shared",
        subagentType: "reflection",
        success: true,
      },
      deps,
    );
    const third = handleMemorySubagentCompletion(
      {
        agentId: "agent-shared",
        conversationId: "conv-shared",
        subagentType: "reflection",
        success: true,
      },
      deps,
    );

    expect(recompileAgentSystemPromptMock).toHaveBeenCalledTimes(1);
    expect(recompileByConversation.has("conv-shared")).toBe(true);
    expect(recompileQueuedByConversation.has("conv-shared")).toBe(true);

    firstDeferred.resolve("compiled-system-prompt");
    await Promise.resolve();

    expect(recompileAgentSystemPromptMock).toHaveBeenCalledTimes(2);
    expect(recompileByConversation.has("conv-shared")).toBe(true);

    secondDeferred.resolve("compiled-system-prompt");

    const [firstMessage, secondMessage, thirdMessage] = await Promise.all([
      first,
      second,
      third,
    ]);
    expect(firstMessage).toBe("Dreamed and made some memories.");
    expect(secondMessage).toBe("Dreamed and made some memories.");
    expect(thirdMessage).toBe("Dreamed and made some memories.");
    expect(recompileByConversation.size).toBe(0);
    expect(recompileQueuedByConversation.size).toBe(0);
  });

  test("does not coalesce recompiles across different conversations for same agent", async () => {
    const deps = {
      recompileByConversation: new Map<string, Promise<void>>(),
      recompileQueuedByConversation: new Set<string>(),
      recompileAgentSystemPromptImpl: recompileAgentSystemPromptMock,
    };

    const [firstMessage, secondMessage] = await Promise.all([
      handleMemorySubagentCompletion(
        {
          agentId: "agent-shared",
          conversationId: "conv-a",
          subagentType: "reflection",
          success: true,
        },
        deps,
      ),
      handleMemorySubagentCompletion(
        {
          agentId: "agent-shared",
          conversationId: "conv-b",
          subagentType: "reflection",
          success: true,
        },
        deps,
      ),
    ]);

    expect(firstMessage).toBe("Dreamed and made some memories.");
    expect(secondMessage).toBe("Dreamed and made some memories.");
    expect(recompileAgentSystemPromptMock).toHaveBeenCalledTimes(2);
    expect(recompileAgentSystemPromptMock).toHaveBeenCalledWith(
      "conv-a",
      "agent-shared",
    );
    expect(recompileAgentSystemPromptMock).toHaveBeenCalledWith(
      "conv-b",
      "agent-shared",
    );
  });
});
