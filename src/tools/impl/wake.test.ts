import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudSchedule } from "@/backend/api/schedules";
import { listTasks } from "@/cron";
import { runWithRuntimeContext } from "@/runtime-context";
import { wake } from "./wake";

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

function inScope<T>(fn: () => T): T {
  return runWithRuntimeContext(SCOPE, fn);
}

describe("Wake", () => {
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

  test("previews long cloud prompts without changing schedule metadata", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    const prefix = `${"a".repeat(158)}🚀`;
    const prompts = [`${prefix}more`, `${prefix}!`, null];
    const schedules = prompts.map((content, index) =>
      cloudSchedule({
        id: `wake-${index}`,
        message: { messages: [{ role: "user", content }] },
        schedule: { type: "recurring", cron_expression: "0 * * * *" },
        status: "paused",
        next_scheduled_time: null,
      }),
    );
    const listed = await inScope(() =>
      wake(
        { action: "list" },
        {
          listLocal: async () => [],
          listCloud: async () => ({
            scheduled_messages: schedules,
            has_next_page: false,
          }),
        },
      ),
    );

    expect(payload(listed)).toMatchObject({
      wakes: [
        {
          id: "wake-0",
          name: "check build",
          prompt: `${prefix}…`,
          recurring: true,
          cron: "0 * * * *",
          status: "paused",
          scheduled_at: null,
        },
        { id: "wake-1", prompt: `${prefix}!` },
        { id: "wake-2", prompt: null },
      ],
    });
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
      const prompt = "Resume local work.".repeat(100);
      const created = await runWithRuntimeContext(scope, () =>
        wake({
          action: "create",
          name: "local follow-up",
          prompt,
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
        wakes: [{ id, prompt: `${prompt.slice(0, 159)}…` }],
      });
      expect((await listTasks({ agent_id: scope.agentId }))[0]?.prompt).toBe(
        prompt,
      );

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
