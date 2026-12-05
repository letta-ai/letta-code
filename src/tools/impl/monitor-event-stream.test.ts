import { expect, test } from "bun:test";
import {
  createMonitorEventStream,
  MONITOR_EVENT_BATCH_CHARS,
  MONITOR_EVENT_BUFFER_CHARS,
  MONITOR_EVENT_LINE_CHARS,
} from "./monitor-event-stream";

test.each(["", "dropped line\n"])(
  "truncates a batch at an emoji boundary with extra input %j",
  (extra) => {
    const events: string[] = [];
    const stream = createMonitorEventStream({
      emit: (event) => events.push(event),
      stopSource: () => {},
    });
    const lines = `${"a".repeat(MONITOR_EVENT_LINE_CHARS)}\n`.repeat(5);
    const prefix = `${lines}🧡`.padEnd(MONITOR_EVENT_BATCH_CHARS - 1, "b");
    stream.onData(`${prefix}🧡tail\n${extra}`);
    stream.finish();

    expect(events[0]?.isWellFormed()).toBe(true);
    expect(events).toEqual([`${prefix}\n...(truncated)`]);
  },
);

test("retains a well-formed tail after trimming the Monitor buffer", () => {
  const events: string[] = [];
  const stream = createMonitorEventStream({
    emit: (event) => events.push(event),
    stopSource: () => {},
  });
  stream.onData(`x🧡🧡${"a".repeat(MONITOR_EVENT_BUFFER_CHARS - 3)}`);
  stream.finish();

  expect(events[0]?.isWellFormed()).toBe(true);
  expect(events).toEqual([
    `${"🧡".padEnd(MONITOR_EVENT_LINE_CHARS, "a")}...(truncated)`,
  ]);
});
