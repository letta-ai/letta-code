import { describe, expect, test } from "bun:test";
import type { PiAiWatchAnalysis } from "./release-analysis.ts";
import {
  hasRecordedOutcome,
  initialTrackerState,
  parseTrackerState,
  recordAnalysis,
} from "./tracker.ts";

describe("pi-ai watch tracker", () => {
  test("keeps errors retryable and replaces them with a later outcome", () => {
    const failed = recordAnalysis(initialTrackerState("0.82.1"), {
      analysis: analysis("0.82.1", "0.83.0"),
      outcome: "error",
      notes: "agent failed",
      processedAt: "2026-08-21T00:00:00Z",
    });
    expect(failed.audit_cursor_version).toBe("0.82.1");
    expect(hasRecordedOutcome(failed, "0.82.1", "0.83.0")).toBe(false);

    const retried = recordAnalysis(failed, {
      analysis: analysis("0.82.1", "0.83.0"),
      outcome: "no_upgrade",
      notes: "reviewed on retry",
      processedAt: "2026-08-21T01:00:00Z",
    });
    expect(retried.audit_cursor_version).toBe("0.83.0");
    expect(retried.processed).toHaveLength(1);
    expect(retried.processed[0]?.outcome).toBe("no_upgrade");
  });

  test("advances cumulative reviews but not replays behind the cursor", () => {
    const human = recordAnalysis(initialTrackerState("0.82.1"), {
      analysis: analysis("0.82.1", "0.84.0"),
      outcome: "needs_human_review",
      notes: "product decision",
    });
    expect(human.audit_cursor_version).toBe("0.84.0");

    const replay = recordAnalysis(initialTrackerState("0.82.1"), {
      analysis: analysis("0.82.1", "0.83.0", false),
      outcome: "no_upgrade",
      notes: "explicit replay",
    });
    expect(replay.audit_cursor_version).toBe("0.82.1");
  });

  test("rejects malformed hidden state", () => {
    expect(() => parseTrackerState("missing")).toThrow(
      "pi-ai tracker hidden state is missing",
    );
    expect(() =>
      parseTrackerState(`<!-- pi-ai-watch-state
{"audit_cursor_version":"latest","last_checked_version":null,"last_checked_at":null,"processed":[]}
-->`),
    ).toThrow("pi-ai tracker hidden state is invalid");
  });
});

function analysis(
  previousVersion: string,
  currentVersion: string,
  isLatestRelease = true,
): PiAiWatchAnalysis {
  return {
    package: "@earendil-works/pi-ai",
    installed_version: "0.82.1",
    previous_version: previousVersion,
    current_version: currentVersion,
    is_latest_release: isLatestRelease,
    published_at: "2026-08-14T00:00:00Z",
    integrity: "sha512-test",
    tarball_url: "https://example.test/pi-ai.tgz",
    previous_git_head: "previous123",
    git_head: "abc123",
    previous_tag_commit: "previous123",
    current_tag_commit: "abc123",
    release_url: `https://github.com/earendil-works/pi/releases/tag/v${currentVersion}`,
    compare_url: `https://github.com/earendil-works/pi/compare/v${previousVersion}...v${currentVersion}`,
    changelog_md: "## Added",
    changed_files: ["packages/ai/src/index.ts"],
    diff_stat: "1 file changed",
    package_json_diff: null,
    workflow_run_url: "https://github.com/letta-ai/letta-code/actions/runs/1",
  };
}
