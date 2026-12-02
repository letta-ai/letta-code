import { expect, test } from "bun:test";
import {
  assertBackgroundTaskCapacity,
  backgroundTasks,
  reserveRemoteBackgroundTask,
} from "./process_manager";

test("local tasks and remote followers have independent capacity", () => {
  const original = process.env.LETTA_MAX_REMOTE_RUNNING_TASKS;
  const addTasks = (count: number, remote: boolean) => {
    for (let i = 0; i < count; i++) {
      const id = `capacity-test-${remote}-${i}`;
      backgroundTasks.set(id, {
        description: id,
        subagentId: id,
        subagentType: "general-purpose",
        status: "running",
        startTime: new Date(),
        outputFile: "",
        remote,
      });
    }
  };

  try {
    delete process.env.LETTA_MAX_REMOTE_RUNNING_TASKS;
    addTasks(32, false);
    addTasks(255, true);
    expect(() => assertBackgroundTaskCapacity()).toThrow("(32/32)");
    expect(() => assertBackgroundTaskCapacity(true)).not.toThrow();
    const release = reserveRemoteBackgroundTask();
    try {
      expect(() => assertBackgroundTaskCapacity(true)).toThrow("(256/256)");
    } finally {
      release();
    }
    expect(() => assertBackgroundTaskCapacity(true)).not.toThrow();
    addTasks(256, true);
    expect(() => assertBackgroundTaskCapacity(true)).toThrow("(256/256)");
    process.env.LETTA_MAX_REMOTE_RUNNING_TASKS = "257";
    expect(() => assertBackgroundTaskCapacity(true)).not.toThrow();
    const local = backgroundTasks.get("capacity-test-false-0");
    if (local) local.status = "completed";
    expect(() => assertBackgroundTaskCapacity()).not.toThrow();
  } finally {
    for (const id of backgroundTasks.keys()) {
      if (id.startsWith("capacity-test-")) backgroundTasks.delete(id);
    }
    if (original === undefined)
      delete process.env.LETTA_MAX_REMOTE_RUNNING_TASKS;
    else process.env.LETTA_MAX_REMOTE_RUNNING_TASKS = original;
  }
});
