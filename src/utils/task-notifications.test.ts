import { expect, test } from "bun:test";
import { runWithRuntimeContext } from "@/runtime-context";
import { resolveNotificationScope } from "./task-notifications";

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
