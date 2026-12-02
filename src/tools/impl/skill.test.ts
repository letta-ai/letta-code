import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_SKILLS_DIR } from "@/agent/skills";
import { LIMITS } from "@/tools/impl/truncation";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";

test("Skill returns the complete wrapped skill body", async () => {
  const workingDirectory = await mkdtemp(join(tmpdir(), "skill-tool-"));
  try {
    const name = "test-instructions";
    const skillDir = join(workingDirectory, PROJECT_SKILLS_DIR, name);
    const body = "Review the changes before responding.\n".repeat(
      Math.ceil(LIMITS.TOOL_RETURN_MAX_CHARS / 30),
    );
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      `---\nname: ${name}\ndescription: Test instructions\n---\n\n${body}`,
    );
    const { contextId } = await prepareToolExecutionContextForSpecificTools(
      ["Skill"],
      { workingDirectory },
    );
    try {
      const result = await executeTool(
        "Skill",
        { skill: name },
        { toolContextId: contextId },
      );
      expect(result.status).toBe("success");
      expect(result.toolReturn).toStartWith(`<skill-content name="${name}">\n`);
      expect(result.toolReturn).toContain(body.trimEnd());
      expect(result.toolReturn).toEndWith("</skill-content>");
    } finally {
      releaseToolExecutionContext(contextId);
    }
  } finally {
    await rm(workingDirectory, { recursive: true, force: true });
  }
});
