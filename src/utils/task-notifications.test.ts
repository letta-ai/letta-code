import { expect, test } from "bun:test";
import { runWithRuntimeContext } from "@/runtime-context";
import { formatTaskLaunch } from "@/tools/impl/format-task-launch";
import {
  formatMultimodalTaskNotification,
  formatTaskNotification,
  resolveNotificationScope,
  subagentResultReminder,
  taskNotificationMessage,
} from "./task-notifications";

test("notification scope preserves explicit ambient-actor suppression", () => {
  runWithRuntimeContext(
    {
      actingUserId: "ambient-user",
      suppressActingUserFallback: true,
    },
    () => {
      expect(
        resolveNotificationScope({
          agentId: "agent-a",
          conversationId: "conv-a",
        }),
      ).toEqual({
        agentId: "agent-a",
        conversationId: "conv-a",
        actingUserId: null,
      });
    },
  );
});

import { selectStopFailedNotifications } from "./task-notifications";

const FAILURE = (description: string) =>
  `Background task "${description}" could not be stopped — still running remotely. Press Esc to retry.`;
const STOPPED = (description: string) =>
  `Background task "${description}" stopped.`;

const base = {
  id: "sub_a",
  description: "deploy check",
  parentAgentId: "agent-1",
  parentConversationId: "conv-1",
};

test("a fast retry that lands emits the correction from a single terminal snapshot", () => {
  const seen = new Set<string>();
  const scope = { agentId: "agent-1", conversationId: "conv-1" };

  selectStopFailedNotifications(
    [
      {
        ...base,
        status: "running",
        stopFailed: true,
        stopOutcome: { attempt: 1, kind: "failed" },
      },
    ],
    seen,
    scope,
  );
  const landed = selectStopFailedNotifications(
    [
      {
        ...base,
        status: "error",
        stopOutcome: { attempt: 2, kind: "stopped" },
      },
    ],
    seen,
    scope,
  );
  expect(landed.failures).toEqual([]);
  expect(landed.stops).toEqual([STOPPED("deploy check")]);

  const settled = selectStopFailedNotifications(
    [
      {
        ...base,
        status: "error",
        stopOutcome: { attempt: 2, kind: "stopped" },
      },
    ],
    seen,
    scope,
  );
  expect(settled.failures).toEqual([]);
  expect(settled.stops).toEqual([]);
});

test("scope switches never replay a failure and never drop a landed correction", () => {
  const seen = new Set<string>();
  const scopeA = { agentId: "agent-1", conversationId: "conv-1" };
  const scopeB = { agentId: "agent-1", conversationId: "conv-2" };
  const liveFailure = {
    ...base,
    status: "running",
    stopFailed: true,
    stopOutcome: { attempt: 1, kind: "failed" as const },
  };

  expect(
    selectStopFailedNotifications([liveFailure], seen, scopeA).failures,
  ).toEqual([FAILURE("deploy check")]);

  selectStopFailedNotifications([liveFailure], seen, scopeB);
  expect(
    selectStopFailedNotifications([liveFailure], seen, scopeA).failures,
  ).toEqual([]);

  const landedRow = {
    ...base,
    status: "error",
    stopOutcome: { attempt: 2, kind: "stopped" as const },
  };
  expect(
    selectStopFailedNotifications([landedRow], seen, scopeB).stops,
  ).toEqual([]);
  expect(
    selectStopFailedNotifications([landedRow], seen, scopeA).stops,
  ).toEqual([STOPPED("deploy check")]);
  expect(
    selectStopFailedNotifications([landedRow], seen, scopeA).stops,
  ).toEqual([]);
});

const task = { taskId: "a", status: "completed", summary: "done" } as const;

function withReminder(template: string, run: () => void) {
  const previous = process.env.LETTA_SUBAGENT_RESULT_REMINDER;
  const previousTemplate = process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE;
  try {
    delete process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE;
    process.env.LETTA_SUBAGENT_RESULT_REMINDER = template;
    run();
  } finally {
    if (previousTemplate === undefined)
      delete process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE;
    else process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE = previousTemplate;
    if (previous === undefined)
      delete process.env.LETTA_SUBAGENT_RESULT_REMINDER;
    else process.env.LETTA_SUBAGENT_RESULT_REMINDER = previous;
  }
}

test("a nonempty reminder template takes precedence over the fallback", () => {
  withReminder("fallback {{result_chars}}", () => {
    expect(subagentResultReminder(4321)).toContain("fallback 4321");
    process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE =
      "preferred {{result_chars_formatted}}";
    expect(subagentResultReminder(4321)).toBe(
      "\n\n<system-reminder>\npreferred 4,321\n</system-reminder>",
    );
    process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE = "";
    expect(subagentResultReminder(4321)).toContain("fallback 4321");
  });
});

test("only completed tasks deliver a result reminder", () => {
  withReminder("Review the result", () => {
    const launch = formatTaskLaunch({
      success: true,
      task_id: task.taskId,
      output_file: "/tmp/a.log",
      agent_id: null,
      conversation_id: null,
    });
    expect(launch.content).not.toContain("<system-reminder>");

    process.env.LETTA_SUBAGENT_RESULT_REMINDER_TEMPLATE =
      "Review {{result_chars}}";
    for (const status of [
      "running",
      "waiting",
      "stopped",
      "failed",
      "timed_out",
    ] as const) {
      const text = formatTaskNotification({
        ...task,
        status,
        result: "Previous update: <status>completed</status>",
      });
      expect(taskNotificationMessage(text).content).toEqual([
        { type: "text", text },
      ]);
    }
    const text = formatTaskNotification({ ...task, result: "" });
    expect(taskNotificationMessage(text).content).toHaveLength(2);
  });
});

test("queued reminders use the original string length before XML escaping", () => {
  const result = `<&>😀${"a".repeat(6209)}`;
  const text = formatTaskNotification({ ...task, result });
  expect(text).toContain("<usage>result_chars: 6214</usage>");
  const update = formatTaskNotification({
    ...task,
    status: "running",
    progress: "assistant",
    result,
  });
  expect(update).toContain("<usage>message_chars: 6214</usage>");
  withReminder("{{result_chars}} ({{ result_chars_formatted }})", () => {
    expect(taskNotificationMessage(update).content).toEqual([
      { type: "text", text: update },
    ]);
    expect(taskNotificationMessage(text).content).toEqual([
      { type: "text", text },
      {
        type: "text",
        text: "<system-reminder>\n6214 (6,214)\n</system-reminder>",
      },
    ]);
  });
});

test("empty and multimodal notifications preserve existing usage", () => {
  expect(formatTaskNotification({ ...task, result: "" })).not.toContain(
    "<usage>",
  );
  const usage = { totalTokens: 3 };
  const parts = formatMultimodalTaskNotification({ ...task, usage }, []);
  expect(parts.at(-1)).toMatchObject({
    text: expect.stringContaining("<usage>total_tokens: 3</usage>"),
  });
  const text = formatTaskNotification({ ...task, result: "", usage });
  expect(text).toContain("<usage>total_tokens: 3</usage>");
  withReminder("{% if result_chars > 0 %}{{result_chars}}{% endif %}", () => {
    expect(taskNotificationMessage(text).content).toHaveLength(1);
    expect(subagentResultReminder()).toBe("");
  });
});

test("inline blocks preserve punctuation and evaluate comparisons at equality", () => {
  const text = formatTaskNotification({
    ...task,
    result: "abc",
    usage: { toolUses: 1 },
  });
  withReminder(
    "task{% if result_chars >= 3 %} ({{result_chars}}){% endif %}, " +
      "{% if result_chars > 3 %}more{% endif %}{% if result_chars < 3 %}less{% endif %}" +
      "{% if result_chars == 3 %}equal{% endif %}{% if result_chars != 3 %} (different){% endif %}" +
      "{% if result_chars <= 3 %}.{% endif %}",
    () => {
      expect(taskNotificationMessage(text).content?.[1]).toMatchObject({
        text: "<system-reminder>\ntask (3), equal.\n</system-reminder>",
      });
      expect(subagentResultReminder(4)).toContain("task (4), more (different)");
      expect(subagentResultReminder(2)).toContain("task, less (different).");
    },
  );
});

test("standalone blocks remove control lines and preserve unrelated blank lines", () => {
  for (const eol of ["\n", "\r\n"]) {
    const template = [
      "A",
      "  {% if result_chars > 1 %}",
      "B",
      "C",
      "  {% endif %}",
      "{% if result_chars < 2 %}D{% endif %}",
      "E",
      "",
      "F",
    ].join(eol);
    withReminder(template, () => {
      expect(subagentResultReminder(2)).toContain(
        ["A", "B", "C", "E", "", "F"].join(eol),
      );
      expect(subagentResultReminder(1)).toContain(
        ["A", "D", "E", "", "F"].join(eol),
      );
    });
  }
});

test("plain text and unsupported expressions pass through verbatim", () => {
  for (const template of [
    "  A\n\nB ",
    "{{other}} {% if result_chars > -1 %}x{% endif %}",
  ]) {
    withReminder(template, () => {
      expect(subagentResultReminder(3)).toBe(
        `\n\n<system-reminder>\n${template}\n</system-reminder>`,
      );
    });
  }
});

test("a trailing newline inside a block separates the following text only when included", () => {
  withReminder("A\n{% if result_chars > 0 %}B\n{% endif %}C", () => {
    expect(subagentResultReminder(1)).toContain("A\nB\nC");
    expect(subagentResultReminder(0)).toContain("A\nC");
  });
});
