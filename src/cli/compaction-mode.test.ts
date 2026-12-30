import { expect, test } from "bun:test";
import { parseStartupCliArgs } from "@/cli/args";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";

test("headless startup only sets a worker override when requested", () => {
  const restore = isolateAmbientLettaTestEnv();
  try {
    const args = ["-p", "hello", "--new-agent"];
    parseStartupCliArgs(args);
    expect(process.env.LETTA_WORKFLOW_COMPACTION_MODE).toBeUndefined();
    process.env.LETTA_WORKFLOW_COMPACTION_MODE = "self_compact_all";
    parseStartupCliArgs([
      ...args,
      "--worker-compaction-mode=self_compact_sliding_window",
    ]);
    expect(process.env.LETTA_WORKFLOW_COMPACTION_MODE).toBe(
      "self_compact_sliding_window",
    );
    expect(() =>
      parseStartupCliArgs([...args, "--worker-compaction-mode", "bad"]),
    ).toThrow("--worker-compaction-mode");
    process.env.LETTA_WORKFLOW_COMPACTION_MODE = "bad";
    expect(() => parseStartupCliArgs(args)).toThrow(
      "LETTA_WORKFLOW_COMPACTION_MODE",
    );
  } finally {
    restore();
  }
});
