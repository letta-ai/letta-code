import { describe, expect, test } from "bun:test";
import {
  emptyTrackerState,
  getCodexAuditCursorTag,
  parseTrackerState,
  renderTrackerBody,
  type TrackerEntry,
  upsertTrackerEntry,
  validateLegacyCodexAuditCursor,
} from "./tracker.ts";

function withoutAuditCursor(body: string): string {
  return body
    .replace(/ {2}"audit_cursor_tag": (?:null|"[^"]+"),\n/, "")
    .replace('  "audit_cursor_validated": true,\n', "");
}

function entry(index: number, outcome: TrackerEntry["outcome"]): TrackerEntry {
  const verdict =
    outcome === "recorded_noop" ? "no-op" : "tool-surface review needed";
  return {
    tag: `rust-v0.${index}.0`,
    previous_tag: `rust-v0.${index - 1}.0`,
    verdict,
    outcome,
    pr_url:
      outcome === "pr_created"
        ? `https://github.com/letta-ai/letta-code/pull/${index}`
        : null,
    notes: `notes ${index}`,
    processed_at: `2026-07-02T00:${String(index).padStart(2, "0")}:00.000Z`,
    compare_url: `https://github.com/openai/codex/compare/rust-v0.${index - 1}.0...rust-v0.${index}.0`,
    workflow_run_url: "https://github.com/letta-ai/letta-code/actions/runs/1",
  };
}

describe("tracker state", () => {
  test("fails closed when hidden state is absent or malformed", () => {
    expect(() => parseTrackerState("plain body")).toThrow(
      "Codex tracker hidden state is missing",
    );
    expect(() =>
      parseTrackerState("<!-- codex-agent-watch-state\nnot json\n-->"),
    ).toThrow("Codex tracker hidden state is invalid");
    expect(() =>
      parseTrackerState(
        '<!-- codex-agent-watch-state\n{"last_checked_tag":null,"last_checked_at":null,"processed":[{}]}\n-->',
      ),
    ).toThrow("Codex tracker hidden state is invalid");
    expect(() =>
      parseTrackerState(
        '<!-- codex-agent-watch-state\n{"audit_cursor_tag":null,"last_checked_tag":"rust-v0.2.0","last_checked_at":"2026-08-20T00:00:00Z","processed":[]}\n-->',
      ),
    ).toThrow("Codex tracker hidden state is invalid");
  });

  test("fails closed on an unsupported durable cursor", () => {
    const state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(1, "no_local_impact"),
    );
    const body = renderTrackerBody(state).replace(
      '"audit_cursor_tag": "rust-v0.1.0"',
      '"audit_cursor_tag": "rust-v0.5.0"',
    );

    expect(() => parseTrackerState(body)).toThrow(
      "Codex tracker hidden state is invalid",
    );
  });

  test("migrates a legacy cursor independently of an older replay", () => {
    let state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(1, "no_local_impact"),
    );
    state = upsertTrackerEntry(state, entry(2, "no_local_impact"));
    state = upsertTrackerEntry(state, entry(3, "no_local_impact"));
    state = upsertTrackerEntry(state, entry(1, "no_local_impact"));

    const legacy = parseTrackerState(
      withoutAuditCursor(renderTrackerBody(state)),
    );
    const migrated = validateLegacyCodexAuditCursor(legacy, [
      "rust-v0.0.0",
      "rust-v0.1.0",
      "rust-v0.2.0",
      "rust-v0.3.0",
    ]);
    expect(migrated.last_checked_tag).toBe("rust-v0.1.0");
    expect(getCodexAuditCursorTag(migrated)).toBe("rust-v0.3.0");
  });

  test("fails closed on a disconnected future legacy replay", () => {
    let state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(1, "no_local_impact"),
    );
    state = upsertTrackerEntry(state, entry(2, "no_local_impact"));
    state = upsertTrackerEntry(state, entry(5, "no_local_impact"));

    expect(() =>
      parseTrackerState(withoutAuditCursor(renderTrackerBody(state))),
    ).toThrow("Codex tracker hidden state is invalid");
  });

  test("does not regress the cursor after an older replay", () => {
    let state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(10, "no_local_impact"),
    );
    state = upsertTrackerEntry(state, entry(5, "no_local_impact"));

    expect(state.last_checked_tag).toBe("rust-v0.5.0");
    expect(getCodexAuditCursorTag(state)).toBe("rust-v0.10.0");
  });

  test("does not let a future replay skip an errored release", () => {
    let state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(1, "no_local_impact"),
    );
    state = upsertTrackerEntry(state, entry(2, "error"));
    state = upsertTrackerEntry(state, entry(5, "no_local_impact"));

    expect(getCodexAuditCursorTag(state)).toBe("rust-v0.1.0");

    state = upsertTrackerEntry(state, entry(2, "no_local_impact"));
    expect(getCodexAuditCursorTag(state)).toBe("rust-v0.2.0");
  });

  test("retains the durable cursor entry when history is truncated", () => {
    let state = upsertTrackerEntry(
      emptyTrackerState(),
      entry(100, "no_local_impact"),
    );
    for (let index = 1; index <= 60; index += 1) {
      state = upsertTrackerEntry(state, entry(index, "no_local_impact"));
    }

    expect(state.processed).toHaveLength(50);
    expect(state.processed.some(({ tag }) => tag === "rust-v0.100.0")).toBe(
      true,
    );
    expect(getCodexAuditCursorTag(state)).toBe("rust-v0.100.0");
  });
});
