import { afterEach, expect, test } from "bun:test";
import {
  assertBackgroundTaskCapacity,
  backgroundTasks,
  reserveRemoteBackgroundTask,
} from "./process_manager";

const originalLimit = process.env.LETTA_MAX_REMOTE_RUNNING_TASKS;
const taskPrefix = "capacity-test-";

afterEach(() => {
  for (const id of backgroundTasks.keys()) {
    if (id.startsWith(taskPrefix)) backgroundTasks.delete(id);
  }
  if (originalLimit === undefined)
    delete process.env.LETTA_MAX_REMOTE_RUNNING_TASKS;
  else process.env.LETTA_MAX_REMOTE_RUNNING_TASKS = originalLimit;
});

function addTasks(count: number, remote: boolean): void {
  for (let i = 0; i < count; i++) {
    const id = `${taskPrefix}${remote}-${i}`;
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
}

test("an explicit remote cap counts running followers and pending reservations", () => {
  process.env.LETTA_MAX_REMOTE_RUNNING_TASKS = "256";
  addTasks(32, false);
  addTasks(255, true);

  const release = reserveRemoteBackgroundTask();
  try {
    expect(() => assertBackgroundTaskCapacity(true)).toThrow("(256/256)");
  } finally {
    release();
  }

  expect(() => assertBackgroundTaskCapacity(true)).not.toThrow();
  addTasks(256, true);
  expect(() => assertBackgroundTaskCapacity(true)).toThrow("(256/256)");
});
