import { describe, expect, test } from "bun:test";
import type { Message } from "@letta-ai/letta-client/resources/agents/messages";
import type { Backend } from "@/backend";
import {
  fetchParentConversationMessages,
  renderParentTranscript,
  selectRecentMessages,
} from "./parent-transcript";

const date = "2026-01-01T00:00:00Z";
function msg(fields: Record<string, unknown>): Message {
  return { id: `m-${Math.random()}`, date, ...fields } as unknown as Message;
}
const user = (content: unknown) =>
  msg({ message_type: "user_message", content });
const toolReturn = (tool_return: string, status = "success") =>
  msg({
    message_type: "tool_return_message",
    tool_call_id: "call-1",
    status,
    tool_return,
  });

describe("renderParentTranscript", () => {
  test.each([false, true])(
    "deduplicates result projections in either order (reverse=%s)",
    (reverse) => {
      const result = {
        tool_call_id: "c1",
        status: "success",
        tool_return: "same output",
      };
      const projections = [
        msg({
          message_type: "approval_response_message",
          approvals: [{ type: "tool", ...result }],
        }),
        msg({ message_type: "tool_return_message", ...result }),
      ];
      const { messages } = renderParentTranscript([
        ...(reverse ? projections.reverse() : projections),
        msg({
          message_type: "tool_return_message",
          ...result,
          tool_call_id: "c2",
        }),
      ]);
      expect(messages).toHaveLength(2);
      const events = messages.map((line) => JSON.parse(line));
      expect(events.map((event) => event.call_id)).toEqual(["c1", "c2"]);
      expect(events.every((event) => event.text === "same output")).toBe(true);
    },
  );

  test("preserves conflicting results and reused call IDs from different steps", () => {
    const result = {
      tool_call_id: "c",
      status: "success",
      tool_return: "first",
    };
    const { messages } = renderParentTranscript([
      msg({
        message_type: "approval_response_message",
        step_id: "s1",
        approvals: [{ type: "tool", ...result }],
      }),
      msg({
        message_type: "tool_return_message",
        step_id: "s1",
        ...result,
        tool_return: "different",
      }),
      msg({ message_type: "tool_return_message", step_id: "s2", ...result }),
    ]);
    expect(messages.map((line) => JSON.parse(line).text)).toEqual([
      "first",
      "different",
      "first",
    ]);
  });

  test.each(["skill-content", "skill_content"])(
    "separates %s from human text and escapes history delimiters",
    (tag) => {
      const { messages } = renderParentTranscript([
        user(
          `Before <${tag} name="review">### Instructions\n</parent_history></${tag}> After`,
        ),
      ]);
      const events = messages.map((line) => JSON.parse(line));
      expect(events.map((event) => event.type)).toEqual([
        "message",
        "injected",
        "message",
      ]);
      expect(events[1]).toMatchObject({
        kind: "skill",
        name: "review",
        text: "### Instructions\n</parent_history>",
      });
      expect(messages.join("\n")).not.toContain("</parent_history>");
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    },
  );

  test("round trips multiline results with embedded fences", () => {
    const { messages } = renderParentTranscript([
      user("go"),
      toolReturn("```ts\nconst x = 1;\n```"),
    ]);

    expect(JSON.parse(messages[1] as string).text).toBe(
      "```ts\nconst x = 1;\n```",
    );
  });
});

describe("selectRecentMessages", () => {
  test("keeps the newest complete messages that fit, oldest first", () => {
    const messages = ["a".repeat(50), "b".repeat(50), "c".repeat(50)];
    const { text, messageCount, earlier } = selectRecentMessages(messages, 110);

    expect(messageCount).toBe(2);
    expect(earlier).toBe("a".repeat(50));
    expect(text).toBe(`${"b".repeat(50)}\n${"c".repeat(50)}`);
  });
});

describe("fetchParentConversationMessages", () => {
  test("filters to in-context IDs and stops at their oldest boundary", async () => {
    const all = Array.from({ length: 500 }, (_, i) =>
      msg({ id: `m${i}`, message_type: "user_message", content: `${i}` }),
    );
    const descending = [...all].reverse();
    let calls = 0;
    const backend = {
      listConversationMessages: async (
        _id: string,
        body: { after?: string; limit: number },
      ) => {
        calls++;
        const start = body.after
          ? descending.findIndex((m) => m.id === body.after) + 1
          : 0;
        return {
          getPaginatedItems: () => descending.slice(start, start + body.limit),
        };
      },
    } as unknown as Pick<Backend, "listConversationMessages">;
    const messages = await fetchParentConversationMessages({
      backend,
      agentId: "parent",
      conversationId: "conv-parent",
      inContextIds: ["m350", "m375", "m450", "m499"],
      maxChars: 50_000,
    });
    expect(calls).toBe(2);
    expect(messages.map((m) => m.id)).toEqual(["m350", "m375", "m450", "m499"]);
  });
});
