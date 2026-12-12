import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSandboxScratchBaseDir } from "@/permissions/memory-perimeter";
import { canonicalizeRoot } from "@/sandbox/spec";
import { composeSubagentChildEnv } from "./subagent-launcher";

test("memory-subagent generates scratchpad under <configDir>/tmp/sandbox/<runId> and preserves parent LETTA_SCRATCHPAD", () => {
  const configDir = mkdtempSync(join(tmpdir(), "letta-subagent-scratch-"));
  try {
    const generated = composeSubagentChildEnv({
      parentProcessEnv: { LETTA_CONFIG_DIR: configDir },
      parentAgentId: "agent-parent",
      launchProfile: "memory-subagent",
      sandbox: "memory-write",
      inheritedPrimaryRoot: null,
      subagentId: "run-42",
    });
    expect(generated.LETTA_SCRATCHPAD).toBe(
      canonicalizeRoot(
        join(
          getSandboxScratchBaseDir({ env: { LETTA_CONFIG_DIR: configDir } }),
          "run-42",
        ),
      ),
    );
    expect(generated.LETTA_SCRATCHPAD).not.toContain("transcripts");

    const inherited = composeSubagentChildEnv({
      parentProcessEnv: {
        LETTA_CONFIG_DIR: configDir,
        LETTA_SCRATCHPAD: "/custom/parent/scratch",
      },
      parentAgentId: "agent-parent",
      launchProfile: "memory-subagent",
      sandbox: "memory-write",
      inheritedPrimaryRoot: null,
      subagentId: "run-42",
    });
    expect(inherited.LETTA_SCRATCHPAD).toBe("/custom/parent/scratch");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
