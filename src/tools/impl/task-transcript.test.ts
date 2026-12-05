import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAllSubagents } from "@/agent/subagent-state";
import {
  closeTaskProgressLog,
  openTaskProgressLog,
  recordTaskEvent,
  recordTaskProgressRemoteText,
  recordTaskProgressText,
  recordTaskProgressToolCall,
  taskEventsFileFor,
} from "./task-transcript";

const SUBAGENT = "subagent-progress-test";
const dirs: string[] = [];

function outputFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "task-progress-"));
  dirs.push(dir);
  const file = join(dir, "task.log");
  writeFileSync(file, "");
  openTaskProgressLog(SUBAGENT, file, undefined, { now: () => new Date(0) });
  return file;
}

function lines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

afterEach(() => {
  closeTaskProgressLog(SUBAGENT);
  clearAllSubagents();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

describe("task progress log", () => {
  test("records nothing once the task's log is closed", () => {
    const file = outputFile();
    closeTaskProgressLog(SUBAGENT);
    recordTaskProgressText(SUBAGENT, "late");
    recordTaskProgressToolCall(SUBAGENT, { id: "t", name: "Bash", args: "" });
    expect(lines(file)).toEqual([]);
  });
});

describe("task log secret scrubbing", () => {
  test.each([
    "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----",
    'p@ss"word\\with\\slashes"9f3k',
  ])("scrubs %j from the event log and output file", (secret) => {
    const dir = mkdtempSync(join(tmpdir(), "task-secrets-"));
    dirs.push(dir);
    const file = join(dir, "task.log");
    writeFileSync(file, "");
    openTaskProgressLog(SUBAGENT, file, undefined, {
      now: () => new Date(0),
      redactions: { DEPLOY_KEY: secret },
    });
    recordTaskProgressToolCall(SUBAGENT, {
      id: "c1",
      name: "Bash",
      args: JSON.stringify({ command: `cat ${secret}` }),
    });
    recordTaskEvent(SUBAGENT, {
      type: "tool_result",
      tool_call_id: "c1",
      is_error: true,
      output: `error: bad key ${secret}`,
    });
    recordTaskEvent(SUBAGENT, { type: "reasoning", text: secret });
    const tail = secret.slice(-16);
    for (const written of [
      readFileSync(file, "utf8"),
      readFileSync(taskEventsFileFor(file), "utf8"),
    ]) {
      expect(written).toContain("DEPLOY_KEY=<REDACTED>");
      expect(written).not.toContain(tail);
      expect(written).not.toContain(JSON.stringify(tail).slice(1, -1));
    }
  });
});

describe("remote worker progress texts", () => {
  test("the parent log writes each remote text once at the worker's time", () => {
    const file = outputFile();
    const entry = { id: "text-1", at: "2026-11-01T21:14:40.833Z", text: "Hi" };
    recordTaskProgressRemoteText(SUBAGENT, entry);
    recordTaskProgressRemoteText(SUBAGENT, entry);
    recordTaskProgressRemoteText(SUBAGENT, {
      id: "text-2",
      at: "",
      text: "Ok",
    });
    expect(lines(file)).toEqual([
      "[2026-11-01T21:14:40.833Z] text: Hi",
      "[1970-01-01T00:00:00.000Z] text: Ok",
    ]);
  });
});
