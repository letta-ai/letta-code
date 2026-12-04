import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { setActiveRuntime } from "@/websocket/listener/runtime";
import type { CronTurnStart } from "@/websocket/listener/types";
import { addTask, readCronFile } from "./cron-file.test-helpers";
import type { CronOccurrenceLog } from "./cron-fire";
import { getCronRunLogPath, readCronRunLogEntries } from "./run-log";
import { startScheduler, stopScheduler } from "./scheduler";

test("one scheduler tick queues all 27 due tasks in a single fire transaction", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "scheduler-tick-"));
  const saved = {
    LETTA_HOME: process.env.LETTA_HOME,
    LETTA_DESKTOP_MODE: process.env.LETTA_DESKTOP_MODE,
    LETTA_MANAGED_CLOUD_RUNTIME: process.env.LETTA_MANAGED_CLOUD_RUNTIME,
    LETTA_CRON_SCHEDULER_SCOPE: process.env.LETTA_CRON_SCHEDULER_SCOPE,
  };
  process.env.LETTA_HOME = root;
  process.env.LETTA_DESKTOP_MODE = "1";
  delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  delete process.env.LETTA_CRON_SCHEDULER_SCOPE;
  const runtime = createRuntime();
  setActiveRuntime(runtime);
  const mkdir = spyOn(fs, "mkdir");
  try {
    const scheduled = new Date(Date.now() - 1000);
    const tasks = Array.from(
      { length: 27 },
      (_, i) =>
        addTask({
          agent_id: "agent-1",
          conversation_id: "conversation-1",
          name: `reminder-${i}`,
          prompt: `prompt-${i}`,
          description: "",
          cron: "* * * * *",
          recurring: false,
          scheduled_for: scheduled,
        }).task,
    );
    const ids = tasks.map((task) => `${task.id}@${scheduled.toISOString()}`);
    const claims: string[][] = [],
      dequeued: string[] = [];
    const consumed = Promise.withResolvers<void>();
    const log: CronOccurrenceLog<CronTurnStart> = {
      claimed: async () => [],
      claim: async (rows) => {
        const keys = rows.map((row) => row.id);
        claims.push(keys);
        return keys;
      },
      started: async () => {},
      drop: async () => {},
    };
    await startScheduler(
      { kind: "local", bufferedAmount: 0, isOpen: () => true, send: () => {} },
      {
        connectionId: "conn-tick",
        wsUrl: "wss://example.test",
        deviceId: "device-tick",
        connectionName: "tick",
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
        cronOccurrenceLog: log,
      },
      async (turn) => {
        dequeued.push(...(turn.cronOccurrenceIds ?? []));
        if (dequeued.length >= ids.length) consumed.resolve();
      },
    );
    expect(claims).toEqual([ids]);
    await consumed.promise;
    expect(dequeued).toEqual(ids);
    expect(
      readCronFile().tasks.every(
        (task) => task.fire_count === 1 && task.status === "fired",
      ),
    ).toBe(true);
    expect(
      mkdir.mock.calls.filter(([path]) => path === join(root, "crons.lock")),
    ).toHaveLength(2);
    await Promise.all(
      tasks.map((task) => readCronRunLogEntries(getCronRunLogPath(task.id))),
    );
  } finally {
    mkdir.mockRestore();
    await stopScheduler();
    setActiveRuntime(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);
