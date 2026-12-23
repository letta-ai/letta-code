import { describe, expect, test } from "bun:test";
import {
  formatChannelControlRequestPrompt,
  parseChannelControlRequestResponse,
} from "@/channels/interactive";
import { formatSlackControlRequestBlocks } from "@/channels/slack/presentation";
import type { ChannelControlRequestEvent } from "@/channels/types";

function createEvent(
  overrides: Partial<ChannelControlRequestEvent> = {},
): ChannelControlRequestEvent {
  return {
    requestId: "req-1",
    kind: "ask_user_question",
    source: {
      channel: "slack",
      accountId: "acct-slack",
      chatId: "C123",
      chatType: "channel",
      messageId: "1712800000.000100",
      threadId: "1712790000.000050",
      agentId: "agent-1",
      conversationId: "conv-1",
    },
    toolName: "AskUserQuestion",
    input: {
      questions: [
        {
          question: "Which approach should we use?",
          header: "Approach",
          options: [
            {
              label: "Fast path",
              description: "Ship the smallest safe patch",
            },
            {
              label: "Deep refactor",
              description: "Restructure the code more thoroughly",
            },
          ],
          multiSelect: false,
        },
      ],
    },
    ...overrides,
  };
}

function expectAllowAnswers(
  parsed: ReturnType<typeof parseChannelControlRequestResponse>,
  expectedAnswers: Record<string, string>,
): void {
  expect(parsed.type).toBe("response");
  if (parsed.type !== "response") {
    throw new Error("Expected response");
  }
  expect("decision" in parsed.response).toBe(true);
  if (!("decision" in parsed.response)) {
    throw new Error("Expected approval response decision");
  }
  const { decision } = parsed.response;
  expect(decision.behavior).toBe("allow");
  if (decision.behavior !== "allow") {
    throw new Error("Expected allow decision");
  }
  expect(decision.updated_input?.answers).toEqual(expectedAnswers);
}

describe("channel interactive prompts", () => {
  test("passes ambiguous multi-question replies through instead of blocking", () => {
    const rawReply =
      "I'll add a token. Fill out everything but the token and I'll add it manually.";
    const parsed = parseChannelControlRequestResponse(
      createEvent({
        input: {
          questions: [
            {
              question:
                "Does the existing $DISCORD_BOT_TOKEN already belong to a Discord application?",
              header: "Bot token",
              options: [
                {
                  label: "Yes, all set up",
                  description: "Bot app exists and is already invited",
                },
                {
                  label: "Bot exists, not invited yet",
                  description: "Token is real but not yet in any server",
                },
                {
                  label: "Need to create from scratch",
                  description: "Token may be stale or the bot does not exist",
                },
              ],
              multiSelect: false,
            },
            {
              question: "DM policy for who can message the bot?",
              header: "DM policy",
              options: [
                {
                  label: "Pairing (Recommended)",
                  description: "Require a pairing code",
                },
                {
                  label: "Allowlist",
                  description: "Only your Discord user ID can DM the bot",
                },
                {
                  label: "Open",
                  description: "Anyone who can DM the bot can talk to it",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      rawReply,
    );

    expectAllowAnswers(parsed, {
      "Does the existing $DISCORD_BOT_TOKEN already belong to a Discord application?":
        rawReply,
      "DM policy for who can message the bot?": rawReply,
    });
  });

  test("parses numbered multi-question replies into updated_input.answers", () => {
    const parsed = parseChannelControlRequestResponse(
      createEvent({
        input: {
          questions: [
            {
              question: "Which approach should we use?",
              header: "Approach",
              options: [
                {
                  label: "Fast path",
                  description: "Ship the smallest safe patch",
                },
                {
                  label: "Deep refactor",
                  description: "Restructure the code more thoroughly",
                },
              ],
              multiSelect: false,
            },
            {
              question: "Which environment should we test in?",
              header: "Env",
              options: [
                {
                  label: "Staging",
                  description: "Safer rollout path",
                },
                {
                  label: "Production",
                  description: "Use the live environment directly",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      "1: 2\n2: staging",
    );

    expect(parsed).toEqual({
      type: "response",
      response: {
        request_id: "req-1",
        decision: {
          behavior: "allow",
          updated_input: {
            questions: [
              {
                question: "Which approach should we use?",
                header: "Approach",
                options: [
                  {
                    label: "Fast path",
                    description: "Ship the smallest safe patch",
                  },
                  {
                    label: "Deep refactor",
                    description: "Restructure the code more thoroughly",
                  },
                ],
                multiSelect: false,
              },
              {
                question: "Which environment should we test in?",
                header: "Env",
                options: [
                  {
                    label: "Staging",
                    description: "Safer rollout path",
                  },
                  {
                    label: "Production",
                    description: "Use the live environment directly",
                  },
                ],
                multiSelect: false,
              },
            ],
            answers: {
              "Which approach should we use?": "Deep refactor",
              "Which environment should we test in?": "Staging",
            },
          },
        },
      },
    });
  });

  test("parses numbered multi-question replies with multi-select answers", () => {
    const parsed = parseChannelControlRequestResponse(
      createEvent({
        input: {
          questions: [
            {
              question: "Which features should we enable?",
              header: "Features",
              options: [
                {
                  label: "Search",
                  description: "Enable full-text search",
                },
                {
                  label: "Sync",
                  description: "Enable background syncing",
                },
                {
                  label: "Alerts",
                  description: "Enable alert notifications",
                },
              ],
              multiSelect: true,
            },
            {
              question: "Which environment should we test in?",
              header: "Env",
              options: [
                {
                  label: "Staging",
                  description: "Safer rollout path",
                },
                {
                  label: "Production",
                  description: "Use the live environment directly",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      "1: 1, 2\n2: staging",
    );

    expect(parsed).toEqual({
      type: "response",
      response: {
        request_id: "req-1",
        decision: {
          behavior: "allow",
          updated_input: {
            questions: [
              {
                question: "Which features should we enable?",
                header: "Features",
                options: [
                  {
                    label: "Search",
                    description: "Enable full-text search",
                  },
                  {
                    label: "Sync",
                    description: "Enable background syncing",
                  },
                  {
                    label: "Alerts",
                    description: "Enable alert notifications",
                  },
                ],
                multiSelect: true,
              },
              {
                question: "Which environment should we test in?",
                header: "Env",
                options: [
                  {
                    label: "Staging",
                    description: "Safer rollout path",
                  },
                  {
                    label: "Production",
                    description: "Use the live environment directly",
                  },
                ],
                multiSelect: false,
              },
            ],
            answers: {
              "Which features should we enable?": "Search, Sync",
              "Which environment should we test in?": "Staging",
            },
          },
        },
      },
    });
  });

  test("shows literal approval input and accounts for every omitted character", () => {
    const command = "echo ``` <!channel> & *literal*";
    const event = createEvent({
      kind: "generic_tool_approval",
      toolName: "Bash",
      input: { command },
    });
    const overhead =
      JSON.stringify(event.input, null, 2).length - command.length;
    for (const extra of [0, 37]) {
      const input = {
        command: command.padEnd(1200 - overhead, "&") + "🌐".repeat(extra),
      };
      const request = { ...event, input };
      const preview = Array.from(JSON.stringify(input, null, 2))
        .slice(0, 1200)
        .join("");
      const sections =
        formatSlackControlRequestBlocks(request)?.flatMap((block) =>
          block.type === "section" && block.text.type === "plain_text"
            ? [block.text.text]
            : [],
        ) ?? [];
      expect(sections.every((text) => text.length <= 3000)).toBe(true);
      for (const prompt of [
        sections.join("\n"),
        formatChannelControlRequestPrompt(request),
      ]) {
        expect(prompt).toContain(preview);
        if (extra) {
          expect(prompt).toContain("37 of 1237 characters omitted");
          expect(prompt).toMatch(/approving.*full.*input/i);
        } else {
          expect(prompt).not.toContain("characters omitted");
        }
      }
    }
  });

  test("treats generic tool approval feedback as a denial message", () => {
    const parsed = parseChannelControlRequestResponse(
      createEvent({
        kind: "generic_tool_approval",
        toolName: "Bash",
        input: { command: "rm -rf /tmp/bench" },
      }),
      "deny - don't touch that directory",
    );

    expect(parsed).toEqual({
      type: "response",
      response: {
        request_id: "req-1",
        decision: {
          behavior: "deny",
          message: "don't touch that directory",
        },
      },
    });
  });
});
