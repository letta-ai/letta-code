import { afterEach, expect, test } from "bun:test";
import {
  __resetBackgroundRetentionConfigForTests,
  __setBackgroundRetentionConfigForTests,
  assertBackgroundProcessCapacity,
  assertBackgroundTaskCapacity,
  type BackgroundRuntimeScope,
  backgroundProcesses,
  backgroundTasks,
  reserveRemoteBackgroundTask,
} from "./process_manager";

const envNames = [
  "LETTA_MAX_REMOTE_RUNNING_TASKS",
  "LETTA_MAX_RUNNING_PROCESSES",
  "LETTA_MAX_RUNNING_TASKS",
] as const;
const originalEnv = envNames.map((name) => process.env[name]);
const taskPrefix = "capacity-test-";
let nextId = 0;

function scope(conversationId: string): BackgroundRuntimeScope {
  return { agentId: "agent-capacity", conversationId };
}

afterEach(() => {
  for (const map of [backgroundTasks, backgroundProcesses]) {
    for (const id of map.keys()) {
      if (id.startsWith(taskPrefix)) map.delete(id);
    }
  }
  envNames.forEach((name, i) => {
    const value = originalEnv[i];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  __resetBackgroundRetentionConfigForTests();
});

function addProcesses(count: number, runtimeScope?: BackgroundRuntimeScope) {
  for (let i = 0; i < count; i++) {
    backgroundProcesses.set(`${taskPrefix}${nextId++}`, {
      process: { kill: () => true },
      command: "sleep",
      status: "running",
      exitCode: null,
      runtimeScope,
    });
  }
}

function addTasks(
  count: number,
  remote: boolean,
  runtimeScope?: BackgroundRuntimeScope,
): void {
  for (let i = 0; i < count; i++) {
    const id = `${taskPrefix}${remote}-${runtimeScope?.conversationId}-${i}`;
    backgroundTasks.set(id, {
      description: id,
      subagentId: id,
      subagentType: "general-purpose",
      status: "running",
      startTime: new Date(),
      outputFile: "",
      remote,
      runtimeScope,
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

test("process capacity is per conversation under a global ceiling", () => {
  const a = scope("conv-a");
  const b = scope("conv-b");
  addProcesses(31, a);
  expect(() => assertBackgroundProcessCapacity(a)).not.toThrow();
  addProcesses(1, a);
  expect(() => assertBackgroundProcessCapacity(a)).toThrow("(32/32)");

  addProcesses(20, b);
  expect(() => assertBackgroundProcessCapacity(b)).not.toThrow();
  expect(() => assertBackgroundProcessCapacity()).toThrow("(52/32)");

  process.env.LETTA_MAX_RUNNING_PROCESSES = "52";
  expect(() => assertBackgroundProcessCapacity(b)).toThrow("(52/52)");
  expect(() => assertBackgroundProcessCapacity(scope("conv-c"))).toThrow(
    "(52/52)",
  );
});

test("local task capacity is per conversation under a global ceiling", () => {
  __setBackgroundRetentionConfigForTests({
    maxRunningTasks: 2,
    maxGlobalRunningTasks: 5,
  });
  const a = scope("conv-a");
  addTasks(2, false, a);
  addTasks(10, true, scope("conv-remote"));
  expect(() => assertBackgroundTaskCapacity(false, a)).toThrow("(2/2)");

  addTasks(2, false, scope("conv-b"));
  expect(() =>
    assertBackgroundTaskCapacity(false, scope("conv-c")),
  ).not.toThrow();
  addTasks(1, false, scope("conv-c"));
  expect(() => assertBackgroundTaskCapacity(false, scope("conv-d"))).toThrow(
    "(5/5)",
  );

  process.env.LETTA_MAX_RUNNING_TASKS = "6";
  expect(() =>
    assertBackgroundTaskCapacity(false, scope("conv-d")),
  ).not.toThrow();
  expect(() => assertBackgroundTaskCapacity()).toThrow("(5/2)");
});
