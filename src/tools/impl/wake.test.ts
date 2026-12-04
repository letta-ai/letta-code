import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError } from "@/backend/api/request";
import type { CloudSchedule } from "@/backend/api/schedules";
import { type CronTask, listTasks } from "@/cron";
import { runWithRuntimeContext } from "@/runtime-context";
import { cancelConversationWakes, wake } from "./wake";

const NOW = new Date("2026-09-24T05:00:00.000Z");
const originalManagedCloudRuntime = process.env.LETTA_MANAGED_CLOUD_RUNTIME;

beforeEach(() => {
  delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
});

afterEach(() => {
  if (originalManagedCloudRuntime) {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = originalManagedCloudRuntime;
  } else {
    delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  }
});
const SCOPE = {
  agentId: "agent-test",
  conversationId: "conv-current",
  actingUserId: "user-test",
};

function payload(result: Awaited<ReturnType<typeof wake>>) {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function cloudSchedule(overrides: Partial<CloudSchedule> = {}): CloudSchedule {
  return {
    id: "schedule-cloud",
    agent_id: SCOPE.agentId,
    name: "check build",
    description: "Self-scheduled wake: check build",
    conversation_id: SCOPE.conversationId,
    message: { messages: [{ role: "user", content: "Check the build." }] },
    schedule: { type: "one-time", scheduled_at: NOW.getTime() + 300_000 },
    next_scheduled_time: new Date(NOW.getTime() + 300_000).toISOString(),
    use_sandbox: true,
    ...overrides,
  };
}

function pausedCloudSchedule(): CloudSchedule {
  return cloudSchedule({
    id: "paused",
    status: "paused",
    schedule: { type: "recurring", cron_expression: "0 * * * *" },
    next_scheduled_time: null,
  });
}

function localTask(overrides: Partial<CronTask> = {}): CronTask {
  return {
    id: "schedule-local",
    agent_id: SCOPE.agentId,
    conversation_id: SCOPE.conversationId,
    name: "check worker",
    description: "Self-scheduled wake: check worker",
    cron: "5 5 24 9 *",
    timezone: "UTC",
    recurring: false,
    prompt: "Check the worker.",
    status: "active",
    created_at: NOW.toISOString(),
    expires_at: null,
    last_fired_at: null,
    fire_count: 0,
    cancel_reason: null,
    jitter_offset_ms: 0,
    last_run_at: null,
    last_run_outcome: null,
    last_run_reason: null,
    last_run_error: null,
    last_missed_at: null,
    missed_count: 0,
    failed_count: 0,
    scheduled_for: new Date(NOW.getTime() + 300_000).toISOString(),
    fired_at: null,
    missed_at: null,
    ...overrides,
  };
}

function inScope<T>(fn: () => T): T {
  return runWithRuntimeContext(SCOPE, fn);
}

describe("Wake", () => {
  test("creates a durable Cloud wake bound to the current conversation", async () => {
    let capturedInput: unknown;
    let capturedActingUser: string | undefined;
    let capturedPlacement: unknown;
    const result = await inScope(() =>
      wake(
        {
          action: "create",
          name: "check deploy",
          prompt: "Check whether the deploy finished.",
          after_seconds: 300,
        },
        {
          now: () => NOW,
          listLocal: async () => [],
          listCloud: async () => ({
            scheduled_messages: [],
            has_next_page: false,
          }),
          resolvePlacement: async (input) => {
            capturedPlacement = input;
            return { runner: "cloud" as const };
          },
          createCloud: async (_agentId, input, actingUserId) => {
            capturedInput = input;
            capturedActingUser = actingUserId;
            return {
              id: "wake-cloud",
              next_scheduled_at: "2026-09-24T05:05:00.000Z",
              use_sandbox: true,
            };
          },
        },
      ),
    );

    expect(result.status).toBe("success");
    expect(capturedPlacement).toEqual({ agentId: SCOPE.agentId });
    expect(capturedActingUser).toBe(SCOPE.actingUserId);
    expect(capturedInput).toMatchObject({
      name: "check deploy",
      conversation_id: SCOPE.conversationId,
      messages: [
        { role: "user", content: "Check whether the deploy finished." },
      ],
      schedule: {
        type: "one-time",
        scheduled_at: NOW.getTime() + 300_000,
      },
    });
    expect(payload(result)).toMatchObject({
      id: "wake-cloud",
      conversation_id: SCOPE.conversationId,
    });
  });

  test("preserves local placement and an explicit timezone", async () => {
    let captured: unknown;
    const result = await inScope(() =>
      wake(
        {
          action: "create",
          name: "check worker",
          prompt: "Check the worker.",
          scheduled_at: "2026-09-24T09:00:00-07:00",
        },
        {
          now: () => NOW,
          listLocal: async () => [],
          listCloud: async () => ({
            scheduled_messages: [],
            has_next_page: false,
          }),
          resolvePlacement: async () => ({ runner: "local" as const }),
          addLocal: async (input) => {
            captured = input;
            return { task: localTask(), warning: "No listener is running." };
          },
        },
      ),
    );

    expect(captured).toMatchObject({
      agent_id: SCOPE.agentId,
      conversation_id: SCOPE.conversationId,
      timezone: "UTC",
      recurring: false,
      scheduled_for: new Date("2026-09-24T16:00:00Z"),
    });
    expect(payload(result)).toMatchObject({
      id: "schedule-local",
      warnings: ["This wake only fires while this session is running."],
    });
  });

  test("lists local and Cloud wakes bound to the current conversation", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    const result = await inScope(() =>
      wake(
        { action: "list" },
        {
          listLocal: async () => [
            localTask(),
            localTask({ id: "fired", status: "fired" }),
          ],
          listCloud: async () => ({
            scheduled_messages: [
              cloudSchedule(),
              pausedCloudSchedule(),
              cloudSchedule({
                id: "other",
                conversation_id: "conv-other",
              }),
            ],
            has_next_page: false,
          }),
        },
      ),
    );

    expect(payload(result)).toMatchObject({
      action: "listed",
      conversation_id: SCOPE.conversationId,
      wakes: [
        { id: "schedule-local" },
        { id: "schedule-cloud", status: "active" },
        { id: "paused", status: "paused", scheduled_at: null },
      ],
    });
  });

  test("lists and cancels a NULL-backed wake from the default conversation", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    const defaultScope = { ...SCOPE, conversationId: "default" };
    const nullBacked = cloudSchedule({ conversation_id: null });
    let deleted = false;
    const deps = {
      listLocal: async () => [],
      listCloud: async () => ({
        scheduled_messages: [
          nullBacked,
          cloudSchedule({ id: "other", conversation_id: "conv-other" }),
        ],
        has_next_page: false,
      }),
      getLocal: async () => null,
      getCloud: async () => nullBacked,
      deleteCloud: async () => {
        deleted = true;
      },
    };

    const listed = await runWithRuntimeContext(defaultScope, () =>
      wake({ action: "list" }, deps),
    );
    expect(payload(listed)).toMatchObject({
      conversation_id: "default",
      wakes: [{ id: "schedule-cloud" }],
    });

    const cancelled = await runWithRuntimeContext(defaultScope, () =>
      wake({ action: "cancel", id: "schedule-cloud" }, deps),
    );
    expect(cancelled.status).toBe("success");
    expect(deleted).toBe(true);
  });

  test("reads and cancels an exact Cloud wake without listing schedules", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    const reads: unknown[][] = [];
    const deletes: unknown[][] = [];
    let listCalls = 0;

    const cancelled = await inScope(() =>
      wake(
        { action: "cancel", id: "schedule-cloud" },
        {
          getLocal: async () => null,
          listLocal: async () => {
            listCalls += 1;
            return [];
          },
          listCloud: async () => {
            listCalls += 1;
            return { scheduled_messages: [], has_next_page: false };
          },
          getCloud: async (...args) => {
            reads.push(args);
            return cloudSchedule();
          },
          deleteCloud: async (...args) => {
            deletes.push(args);
          },
        },
      ),
    );

    expect(cancelled.status).toBe("success");
    expect(listCalls).toBe(0);
    expect(reads).toEqual([
      [SCOPE.agentId, "schedule-cloud", SCOPE.actingUserId],
    ]);
    expect(deletes).toEqual([
      [SCOPE.agentId, "schedule-cloud", SCOPE.actingUserId],
    ]);
  });

  test("does not cancel an exact Cloud wake owned by another conversation", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    let deleted = false;
    let listCalls = 0;

    const result = await inScope(() =>
      wake(
        { action: "cancel", id: "schedule-cloud" },
        {
          getLocal: async () => null,
          listLocal: async () => {
            listCalls += 1;
            return [];
          },
          listCloud: async () => {
            listCalls += 1;
            return { scheduled_messages: [], has_next_page: false };
          },
          getCloud: async () =>
            cloudSchedule({ conversation_id: "conv-other" }),
          deleteCloud: async () => {
            deleted = true;
          },
        },
      ),
    );

    expect(result.status).toBe("error");
    expect(payload(result).error).toBe(
      "Wake schedule-cloud was not found in the current conversation.",
    );
    expect(listCalls).toBe(0);
    expect(deleted).toBe(false);
  });

  test("preserves not-found behavior for an exact Cloud wake", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    let listCalls = 0;

    const result = await inScope(() =>
      wake(
        { action: "cancel", id: "missing" },
        {
          getLocal: async () => null,
          listLocal: async () => {
            listCalls += 1;
            return [];
          },
          listCloud: async () => {
            listCalls += 1;
            return { scheduled_messages: [], has_next_page: false };
          },
          getCloud: async () => {
            throw new ApiRequestError("not found", 404, "");
          },
          deleteCloud: async () => {
            throw new Error("delete should not be called");
          },
        },
      ),
    );

    expect(result.status).toBe("error");
    expect(payload(result).error).toBe(
      "Wake missing was not found in the current conversation.",
    );
    expect(listCalls).toBe(0);
  });

  test("preserves non-not-found errors from an exact Cloud read", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";

    const result = await inScope(() =>
      wake(
        { action: "cancel", id: "schedule-cloud" },
        {
          getLocal: async () => null,
          getCloud: async () => {
            throw new ApiRequestError("schedule service unavailable", 503, "");
          },
        },
      ),
    );

    expect(result.status).toBe("error");
    expect(payload(result).error).toBe("schedule service unavailable");
  });

  test("cancels an exact local wake without listing schedules", async () => {
    let listCalls = 0;
    let deletedId: string | undefined;

    const result = await inScope(() =>
      wake(
        { action: "cancel", id: "schedule-local" },
        {
          getLocal: async () => localTask(),
          listLocal: async () => {
            listCalls += 1;
            return [];
          },
          listCloud: async () => {
            listCalls += 1;
            return { scheduled_messages: [], has_next_page: false };
          },
          getCloud: async () => {
            throw new Error("Cloud read should not be called");
          },
          deleteLocal: async (id) => {
            deletedId = id;
            return true;
          },
        },
      ),
    );

    expect(result.status).toBe("success");
    expect(payload(result)).not.toHaveProperty("runner");
    expect(listCalls).toBe(0);
    expect(deletedId).toBe("schedule-local");
  });

  test("rejects ambiguous timing and high-frequency recurring wakes", async () => {
    const deps = {
      now: () => NOW,
      listLocal: async () => [],
      listCloud: async () => ({
        scheduled_messages: [],
        has_next_page: false,
      }),
    };
    const ambiguous = await inScope(() =>
      wake(
        {
          action: "create",
          name: "ambiguous",
          prompt: "Do the thing.",
          after_seconds: 300,
          cron: "*/5 * * * *",
        },
        deps,
      ),
    );
    expect(ambiguous.status).toBe("error");

    const tooFrequent = await inScope(() =>
      wake(
        {
          action: "create",
          name: "too frequent",
          prompt: "Do the thing.",
          cron: "* * * * *",
        },
        deps,
      ),
    );
    expect(tooFrequent.status).toBe("error");
    expect(payload(tooFrequent).error).toContain("more often than hourly");
  });

  test("allows hourly recurrence and caps active wakes per conversation", async () => {
    let recurringInput: unknown;
    const hourly = await inScope(() =>
      wake(
        {
          action: "create",
          name: "hourly check",
          prompt: "Run the hourly check.",
          cron: "0 * * * *",
        },
        {
          now: () => NOW,
          listLocal: async () => [],
          listCloud: async () => ({
            scheduled_messages: [],
            has_next_page: false,
          }),
          resolvePlacement: async () => ({ runner: "local" as const }),
          addLocal: async (input) => {
            recurringInput = input;
            return {
              task: localTask({ recurring: true, cron: "0 * * * *" }),
            };
          },
        },
      ),
    );
    expect(hourly.status).toBe("success");
    expect(recurringInput).toMatchObject({
      recurring: true,
      cron: "0 * * * *",
      timezone: "UTC",
    });

    const capped = await inScope(() =>
      wake(
        {
          action: "create",
          name: "one too many",
          prompt: "This should not be created.",
          after_seconds: 300,
        },
        {
          now: () => NOW,
          listLocal: async () =>
            Array.from({ length: 20 }, (_, index) =>
              localTask({ id: `wake-${index}` }),
            ),
          listCloud: async () => ({
            scheduled_messages: [],
            has_next_page: false,
          }),
          resolvePlacement: async () => ({ runner: "local" as const }),
        },
      ),
    );
    expect(capped.status).toBe("error");
    expect(payload(capped).error).toContain("max 20");
  });

  test("creates a wake with 19 active wakes and a paused Cloud wake", async () => {
    const result = await inScope(() =>
      wake(
        {
          action: "create",
          name: "next check",
          prompt: "Check the build.",
          after_seconds: 300,
        },
        {
          now: () => NOW,
          listLocal: async () =>
            Array.from({ length: 19 }, (_, index) =>
              localTask({ id: `active-${index}` }),
            ),
          listCloud: async () => ({
            scheduled_messages: [pausedCloudSchedule()],
            has_next_page: false,
          }),
          resolvePlacement: async () => ({ runner: "local" as const }),
          addLocal: async () => ({ task: localTask() }),
        },
      ),
    );

    expect(result.status).toBe("success");
  });

  test("requires an active runtime scope", async () => {
    const result = await wake(
      { action: "list" },
      { listLocal: async () => [] },
    );
    expect(result.status).toBe("error");
    expect(payload(result).error).toContain("current agent and conversation");
  });

  test("uses the real local scheduler for local-backend conversations", async () => {
    const directory = mkdtempSync(join(tmpdir(), "letta-wake-test-"));
    const previousHome = process.env.LETTA_HOME;
    process.env.LETTA_HOME = directory;
    try {
      const scope = {
        agentId: "agent-local-test",
        conversationId: "conv-local",
      };
      const created = await runWithRuntimeContext(scope, () =>
        wake({
          action: "create",
          name: "local follow-up",
          prompt: "Resume local work.",
          after_seconds: 60,
        }),
      );
      expect(created.status).toBe("success");
      expect(payload(created)).toMatchObject({
        conversation_id: scope.conversationId,
      });
      expect((await listTasks({ agent_id: scope.agentId }))[0]?.timezone).toBe(
        "UTC",
      );

      const id = String(payload(created).id);
      const listed = await runWithRuntimeContext(scope, () =>
        wake({ action: "list" }),
      );
      expect(payload(listed)).toMatchObject({
        wakes: [{ id }],
      });

      const cancelled = await runWithRuntimeContext(scope, () =>
        wake({ action: "cancel", id }),
      );
      expect(cancelled.status).toBe("success");
    } finally {
      if (previousHome === undefined) delete process.env.LETTA_HOME;
      else process.env.LETTA_HOME = previousHome;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("conversation stop deletes its Cloud schedules and preserves sibling schedules", async () => {
  const removed: string[] = [];
  const own = pausedCloudSchedule();
  await inScope(() =>
    cancelConversationWakes(SCOPE, {
      listLocal: async () => [],
      listCloud: async () => ({
        scheduled_messages: [
          own,
          cloudSchedule({ id: "sibling", conversation_id: "conv-sibling" }),
        ],
        has_next_page: false,
      }),
      getCloud: async () => own,
      deleteCloud: async (_agent, id) => {
        removed.push(id);
      },
    }),
  );
  expect(removed).toEqual([own.id]);
});
