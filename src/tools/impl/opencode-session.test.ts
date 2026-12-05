import { expect, test } from "bun:test";
import { runExternalCodingAgent } from "./external-coding-agent";
import { withOpenCodeSkillRoots } from "./opencode-session";

test("OpenCode cancellation and invalid model fail before starting a process", async () => {
  const options = {
    type: "opencode" as const,
    parentAgentId: "parent",
    prompt: "test",
  };
  const cancelled = await runExternalCodingAgent({
    ...options,
    signal: AbortSignal.abort(new Error("cancelled")),
  });
  expect(cancelled).toMatchObject({ success: false, error: "cancelled" });
  const invalid = await runExternalCodingAgent({
    ...options,
    model: "unqualified",
  });
  expect(invalid.success).toBe(false);
  expect(invalid.error).toContain("provider/model");
});

test("adds scoped skills to OpenCode config without dropping existing paths or options", () => {
  const config = `{
    "model": "openai/gpt-5",
    "skills": { "paths": ["~/local-skills"], "urls": ["https://example.com/skills"] }
  }`;
  const roots = [
    "/bundled/shared",
    "/repo/.agents/skills",
    "/parent/memory/skills",
  ];
  const merged = withOpenCodeSkillRoots(roots, config);
  expect(JSON.parse(merged)).toEqual({
    model: "openai/gpt-5",
    skills: {
      paths: [...roots, "~/local-skills"],
      urls: ["https://example.com/skills"],
    },
  });
  expect(withOpenCodeSkillRoots(roots, merged)).toBe(merged);
  expect(JSON.parse(withOpenCodeSkillRoots(roots)).skills.paths).toEqual(roots);
});
