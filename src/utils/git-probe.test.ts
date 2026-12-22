import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempGitRepo } from "@/test-utils/temp-git-repo";
import { execGitProbe } from "./git-probe";

test("Git sees the probe overrides even when the project sets its own commands", async () => {
  const { dir, git, cleanup } = createTempGitRepo();
  try {
    const expected = {
      "core.fsmonitor": "false",
      "core.hookspath": "/dev/null",
      "core.pager": "cat",
      "core.sshcommand": "false",
      "diff.external": "",
      "credential.helper": "",
      "log.showsignature": "false",
    };
    for (const key of Object.keys(expected)) git("config", key, "untrusted");
    const { stdout } = await execGitProbe(
      ["config", "--null", "--get-regexp", "^(core|credential|diff|log)\\."],
      { cwd: dir, timeoutMs: 5000 },
    );
    const effective = Object.fromEntries(
      stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.split("\n")),
    );
    expect(effective).toMatchObject(expected);
    expect(git("config", "core.fsmonitor")).toBe("untrusted");
  } finally {
    cleanup();
  }
});

test("diff probes return a built-in patch without running external diff or text conversion", async () => {
  const { dir, git, cleanup } = createTempGitRepo();
  try {
    await writeFile(join(dir, "tracked"), "before\n");
    git("add", "tracked");
    git("commit", "-qm", "initial");
    await writeFile(join(dir, "tracked"), "after\n");
    git("config", "diff.external", "echo ran >.git/external-ran; :");
    const options = { cwd: dir, timeoutMs: 5000 };
    const patch = await execGitProbe(["diff", "--binary", "HEAD"], options);
    expect(existsSync(join(dir, ".git", "external-ran"))).toBe(false);
    expect(patch.stdout).toContain("-before\n+after");

    await writeFile(
      join(dir, ".git", "info", "attributes"),
      "tracked diff=custom\n",
    );
    git("config", "diff.custom.textconv", "echo ran >.git/textconv-ran; cat");
    const converted = await execGitProbe(["diff", "HEAD"], options);
    expect(existsSync(join(dir, ".git", "textconv-ran"))).toBe(false);
    expect(converted.stdout).toContain("-before\n+after");
  } finally {
    cleanup();
  }
});
