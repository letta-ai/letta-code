import { afterEach, describe, expect, test } from "bun:test";
import {
  consumeQueuedSkillContent,
  queueSkillContent,
} from "./skill-content-registry";

describe("skill content registry", () => {
  afterEach(() => {
    consumeQueuedSkillContent();
  });

  test("only the conversation that loaded a skill receives its content", () => {
    const conversationA = { agentId: "agent-1", conversationId: "conv-a" };
    const conversationB = { agentId: "agent-1", conversationId: "conv-b" };

    queueSkillContent("call-a", "skill body for A", conversationA);

    expect(consumeQueuedSkillContent(conversationB)).toEqual([]);
    expect(consumeQueuedSkillContent(conversationA)).toEqual([
      { toolCallId: "call-a", content: "skill body for A" },
    ]);
    expect(consumeQueuedSkillContent(conversationA)).toEqual([]);
  });
});
