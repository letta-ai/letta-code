import { describe, expect, test } from "bun:test";
import type { BuiltinSkillWatchAnalysis } from "./analysis.ts";
import type { ReviewEvidence } from "./evidence.ts";
import {
  emptyTrackerState,
  hasTerminalCandidate,
  parseTrackerState,
  recordOutcome,
  renderTrackerBody,
  startCandidate,
} from "./tracker.ts";

const INVENTORY = ["creating-skills", "syncing-memory-filesystem"];
const EVIDENCE_URL =
  "https://github.com/letta-ai/letta-code/issues/1#issuecomment-1";

describe("built-in skills tracker", () => {
  test("terminal outcomes advance only the selected skill", () => {
    const analysis = fakeAnalysis("creating-skills", 1);
    const next = recordOutcome(startCandidate(emptyTrackerState(), analysis), {
      analysis,
      outcome: "no_drift",
      notes: "current",
      processedAt: "2026-08-26T01:00:00.000Z",
      evidence: fakeEvidence(analysis),
      evidenceUrl: EVIDENCE_URL,
    });

    expect(next.skills["creating-skills"]).toMatchObject({
      candidate_id: analysis.candidate_id,
      audited_sha: "a".repeat(40),
      outcome: "no_drift",
    });
    expect(next.skills["syncing-memory-filesystem"]).toBeUndefined();
    expect(hasTerminalCandidate(next, analysis.candidate_id)).toBe(true);
  });

  test("errors remain retryable and do not advance the skill audit", () => {
    const analysis = fakeAnalysis("creating-skills", 2);
    const next = recordOutcome(startCandidate(emptyTrackerState(), analysis), {
      analysis,
      outcome: "error",
      notes: "action failed",
      processedAt: "2026-08-26T01:00:00.000Z",
    });

    expect(next.skills["creating-skills"]).toBeUndefined();
    expect(next.history[0]?.outcome).toBe("error");
    expect(hasTerminalCandidate(next, analysis.candidate_id)).toBe(false);
    expect(next.pending["creating-skills"]?.candidate_id).toBe(
      analysis.candidate_id,
    );
    expect(startCandidate(next, analysis)).toEqual(next);
    expect(parseTrackerState(renderTrackerBody(next, INVENTORY))).toEqual(next);
  });

  test("rejects malformed hidden state", () => {
    expect(() =>
      parseTrackerState("<!-- builtin-skills-agent-watch-state\n{}\n-->"),
    ).toThrow("hidden state is invalid");
  });

  test("does not let a later error replace a terminal outcome", () => {
    const analysis = fakeAnalysis("creating-skills", 4);
    const terminal = recordOutcome(
      startCandidate(emptyTrackerState(), analysis),
      {
        analysis,
        outcome: "no_drift",
        notes: "current",
        evidence: fakeEvidence(analysis),
        evidenceUrl: EVIDENCE_URL,
        processedAt: "2026-08-26T01:00:00.000Z",
      },
    );
    const afterError = recordOutcome(terminal, {
      analysis,
      outcome: "error",
      notes: "late failure",
      processedAt: "2026-08-26T02:00:00.000Z",
    });

    expect(afterError).toEqual(terminal);
    expect(afterError.history[0]?.outcome).toBe("no_drift");
  });

  test("tracks and completes pending candidates independently", () => {
    const first = fakeAnalysis("creating-skills", 5);
    const second = fakeAnalysis("syncing-memory-filesystem", 6);
    const pending = startCandidate(
      startCandidate(emptyTrackerState(), first),
      second,
    );

    expect(Object.keys(pending.pending).sort()).toEqual(INVENTORY);
    const completed = recordOutcome(pending, {
      analysis: first,
      outcome: "no_drift",
      notes: "current",
      evidence: fakeEvidence(first),
      evidenceUrl: EVIDENCE_URL,
    });
    expect(completed.pending["creating-skills"]).toBeUndefined();
    expect(completed.pending["syncing-memory-filesystem"]?.candidate_id).toBe(
      second.candidate_id,
    );
  });
});

function fakeAnalysis(
  skill: string,
  candidateNumber: number,
): BuiltinSkillWatchAnalysis {
  const candidateId = `${skill}@aaaaaaaaaaaa-${candidateNumber.toString(16).padStart(16, "0")}`;
  return {
    schema_version: 1,
    candidate_id: candidateId,
    skill,
    skill_path: `src/skills/builtin/${skill}`,
    skill_files: [`src/skills/builtin/${skill}/SKILL.md`],
    skill_digest: "b".repeat(64),
    current_sha: "a".repeat(40),
    audit_at: "2026-08-26T00:00:00.000Z",
    previous_audit: null,
    repository_changes: {
      previous_sha: null,
      changed_files: [],
      commits: [],
      history_available: false,
      truncated: false,
    },
    skill_inventory: INVENTORY,
    workflow_run_url: "https://github.com/letta-ai/letta-code/actions/runs/1",
  };
}

function fakeEvidence(analysis: BuiltinSkillWatchAnalysis): ReviewEvidence {
  return {
    schema_version: 1,
    candidate_id: analysis.candidate_id,
    skill: analysis.skill,
    sources: [
      {
        locator: analysis.skill_path,
        revision: analysis.current_sha,
        content_digest: analysis.skill_digest,
        retrieved_at: analysis.audit_at,
        excerpt: "the selected skill matches its current owning source",
        claims: ["skill files reviewed against current source"],
      },
    ],
    probes: [],
  };
}
