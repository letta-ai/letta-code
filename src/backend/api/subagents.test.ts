import { expect, jest, test } from "bun:test";
import { ApiRequestError } from "./request";
import { queueSubagentUpdates } from "./subagents";

test("serializes completion and stop behind creation and survives a failed update", async () => {
  const created = Promise.withResolvers<string>();
  const completing = Promise.withResolvers<void>();
  const writingCompletion = Promise.withResolvers<void>();
  const writingStop = Promise.withResolvers<void>();
  const writes: string[] = [];
  const update = queueSubagentUpdates(created.promise, async (id, change) => {
    writes.push(`${id}:${change.status}`);
    if (change.status === "completed") {
      writingCompletion.resolve();
      await completing.promise;
    } else {
      writingStop.resolve();
    }
  });

  update({ status: "completed" });
  update({ status: "stopped" });
  await Promise.resolve();
  expect(writes).toHaveLength(0);

  created.resolve("subagent-record");
  await writingCompletion.promise;
  expect(writes).toEqual(["subagent-record:completed"]);

  completing.reject(new Error("transient write failure"));
  await writingStop.promise;
  expect(writes).toEqual([
    "subagent-record:completed",
    "subagent-record:stopped",
  ]);
});

test("retries a transient terminal write before the next queued update", async () => {
  const first = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const failure = {
    status: "failed",
    error_code: "worker_error",
    error_message: "Turn failed",
  } as const;
  const writes: object[] = [];
  const update = queueSubagentUpdates(
    Promise.resolve("subagent"),
    async (_id, change) => {
      writes.push(change);
      if (writes.length === 1) {
        first.resolve();
        throw new ApiRequestError("Unavailable", 503, "");
      }
      if (change.status === "stopped") stopped.resolve();
    },
  );
  jest.useFakeTimers();
  try {
    update(failure);
    update({ status: "stopped" });
    await first.promise;
    await Promise.resolve();
    jest.runOnlyPendingTimers();
    await stopped.promise;
    expect(writes).toEqual([failure, failure, { status: "stopped" }]);
  } finally {
    jest.useRealTimers();
  }
});
