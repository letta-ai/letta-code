import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKLOAD_SYSTEMD_SLICE_ENV } from "@/utils/systemd-workload-scope";
import { runExternalCodingAgent } from "./external-coding-agent";
import { runOpenCodeTurn, withOpenCodeSkillRoots } from "./opencode-session";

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

test.skipIf(process.platform !== "linux")(
  "OpenCode reports a missing executable when the managed launcher exits",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opencode-startup-"));
    try {
      await writeFile(
        join(cwd, "systemd-run"),
        "#!/bin/sh\nprintf '%s\\n' 'Failed to find executable opencode: No such file or directory' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const result = await runOpenCodeTurn(
        { cwd, parentAgentId: "agent-parent", prompt: "Fix the bug" },
        { PATH: cwd, [WORKLOAD_SYSTEMD_SLICE_ENV]: "test.slice" },
      );
      expect(result).toMatchObject({
        success: false,
        error: "Required executable 'opencode' was not found on PATH",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("adds scoped skills to OpenCode config without dropping existing paths or options", () => {
  const config = `{
    "model": "openai/gpt-5.4",
    "skills": { "paths": ["~/local-skills"], "urls": ["https://example.com/skills"] }
  }`;
  const roots = [
    "/bundled/shared",
    "/repo/.agents/skills",
    "/parent/memory/skills",
  ];
  const merged = withOpenCodeSkillRoots(roots, config);
  expect(JSON.parse(merged)).toEqual({
    model: "openai/gpt-5.4",
    skills: {
      paths: [...roots, "~/local-skills"],
      urls: ["https://example.com/skills"],
    },
  });
  expect(withOpenCodeSkillRoots(roots, merged)).toBe(merged);
  expect(JSON.parse(withOpenCodeSkillRoots(roots)).skills.paths).toEqual(roots);
});
