import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentLifecycle } from "./lifecycle";

const job = { id: "bash_3", label: "grep -r needle ." };

function tracked(waitTimeoutMs?: number) {
  const notifications: string[] = [];
  const rowStatuses: string[] = [];
  const lifecycle = new SubagentLifecycle({
    taskId: "task_1",
    description: "research",
    waitTimeoutMs,
    openStatusWriter: (initial) => {
      rowStatuses.push(initial);
      return (status) => rowStatuses.push(status);
    },
    deliver: (notification) => notifications.push(notification),
  });
  return { lifecycle, notifications, rowStatuses };
}

describe("subagent lifecycle", () => {
  const originalConfigDir = process.env.LETTA_CONFIG_DIR;
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "subagent-lifecycle-"));
    process.env.LETTA_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfigDir;
    rmSync(configDir, { recursive: true, force: true });
  });

  test("a report turn followed by a wake-up turn reaches the parent in order", () => {
    const { lifecycle, notifications } = tracked();
    lifecycle.handle({ type: "background_changed", jobs: [job] });
    lifecycle.handle({ type: "turn_ended", text: "FULL REPORT", turnId: "a" });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<seq>1</seq>");
    expect(notifications[0]).toContain("<status>waiting</status>");
    expect(notifications[0]).toContain("<result>FULL REPORT</result>");
    expect(notifications[0]).toMatch(
      /<waiting-on>bash_3: grep -r needle \. \(deadline \d\d:\d\d UTC\)<\/waiting-on>/,
    );
    expect(lifecycle.outcome).toBeUndefined();

    lifecycle.handle({ type: "background_changed", jobs: [] });
    lifecycle.handle({ type: "woke" });
    lifecycle.handle({
      type: "turn_ended",
      text: "That is just the grep finishing; nothing changes.",
      turnId: "b",
    });
    expect(lifecycle.outcome?.status).toBe("completed");
    expect(notifications).toHaveLength(1);

    expect(lifecycle.deliverTerminal()).toBe(true);
    expect(lifecycle.deliverTerminal()).toBe(false);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toContain("<seq>2</seq>");
    expect(notifications[1]).toContain("<status>completed</status>");
    expect(notifications[1]).toContain(
      "<result>FULL REPORT\n\nThat is just the grep finishing; nothing changes.</result>",
    );
  });

  test("a repeated turn id is recorded once and identical text is kept", () => {
    const { lifecycle, notifications } = tracked();
    lifecycle.handle({ type: "background_changed", jobs: [job] });
    lifecycle.handle({ type: "turn_ended", text: "same", turnId: "a" });
    lifecycle.handle({ type: "turn_ended", text: "same", turnId: "a" });
    lifecycle.handle({ type: "woke" });
    lifecycle.handle({ type: "turn_ended", text: "same", turnId: "b" });
    expect(notifications).toHaveLength(2);
    expect(lifecycle.assembledReport()).toBe("same\n\nsame");
    lifecycle.handle({ type: "stopped", reason: "Stopped by parent" });
    expect(lifecycle.outcome?.status).toBe("stopped");
  });

  test("events after a terminal state never notify", () => {
    const { lifecycle, notifications } = tracked();
    lifecycle.handle({ type: "turn_ended", text: "done" });
    lifecycle.deliverTerminal();
    lifecycle.handle({ type: "background_changed", jobs: [job] });
    lifecycle.handle({ type: "turn_ended", text: "late" });
    lifecycle.handle({ type: "error", error: "late failure" });
    expect(notifications).toHaveLength(1);
    expect(lifecycle.outcome?.status).toBe("completed");
    expect(lifecycle.assembledReport()).toBe("done");
  });

  test("an oversized terminal report spills whole to a file with a preview and pointer", () => {
    const { lifecycle, notifications } = tracked();
    const first = `FIRST-TURN ${"a".repeat(20_000)}`;
    const second = `SECOND-TURN ${"b".repeat(20_000)} END-OF-REPORT`;
    lifecycle.handle({ type: "background_changed", jobs: [job] });
    lifecycle.handle({ type: "turn_ended", text: first });
    lifecycle.handle({ type: "background_changed", jobs: [] });
    lifecycle.handle({ type: "woke" });
    lifecycle.handle({ type: "turn_ended", text: second });
    lifecycle.deliverTerminal({ header: "HEADER" });

    const terminal = notifications[1] ?? "";
    expect(terminal.length).toBeLessThan(40_000);
    expect(terminal).toContain("HEADER\n\nFIRST-TURN");
    expect(terminal).toContain("[Output truncated: showing 32,000 of");
    const path = terminal.match(/\[Full output written to: (.+)\]/)?.[1];
    expect(path).toContain(join(configDir, "projects"));
    expect(path).toContain("agent-tools");
    expect(path).toContain("task_1-seq2-");
    expect(readFileSync(path as string, "utf8")).toBe(
      `HEADER\n\n${first}\n\n${second}`,
    );
  });

  test("each wait gets its own timeout and expiry reports timed_out with the report", async () => {
    const { lifecycle, notifications, rowStatuses } = tracked(80);
    lifecycle.handle({ type: "model_output" });
    expect(rowStatuses).toEqual(["starting", "running"]);
    expect(notifications).toHaveLength(0);
    lifecycle.handle({ type: "background_changed", jobs: [job] });
    lifecycle.handle({ type: "turn_ended", text: "one" });
    await Bun.sleep(50);
    lifecycle.handle({ type: "woke" });
    lifecycle.handle({ type: "turn_ended", text: "two" });
    await Bun.sleep(50);
    expect(lifecycle.outcome).toBeUndefined();
    await Bun.sleep(60);
    expect(lifecycle.outcome?.status).toBe("timed_out");

    lifecycle.deliverTerminal();
    expect(rowStatuses).toEqual([
      "starting",
      "running",
      "idle",
      "running",
      "idle",
      "timed_out",
    ]);
    expect(notifications).toHaveLength(3);
    expect(notifications[2]).toContain("<status>timed_out</status>");
    expect(notifications[2]).toContain("<result>one\n\ntwo\n\n[Timed out");
    expect(notifications[2]).toContain("The jobs were left running");
  });
});
