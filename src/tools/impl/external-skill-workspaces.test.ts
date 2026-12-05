import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import {
  resolveExternalCodingAgentSkillRoots,
  stageExternalSkillWorkspaces,
} from "./external-skill-workspaces";

test("concurrent workers get separate skill workspaces and clean up independently", async () => {
  const source = await mkdtemp(join(tmpdir(), "worker-skill-fixture-"));
  try {
    const roots = [join(source, "custom"), join(source, "shared")] as const;
    await Promise.all(
      roots.map(async (root) => {
        const skill = join(root, "same-name");
        await mkdir(skill, { recursive: true });
        await writeFile(join(skill, "SKILL.md"), root);
        await writeFile(join(skill, "script.sh"), "original");
      }),
    );
    await using cursor = await stageExternalSkillWorkspaces(roots, ".cursor");
    const cursorSkill = join(
      cursor.directories[0] ?? "",
      ".cursor",
      "skills",
      "same-name",
    );
    let agySkill = "";
    {
      await using agy = await stageExternalSkillWorkspaces(roots, ".agents");
      expect(agy.directories).toHaveLength(2);
      agySkill = join(
        agy.directories[0] ?? "",
        ".agents",
        "skills",
        "same-name",
      );
      expect(await readFile(join(agySkill, "SKILL.md"), "utf8")).toBe(roots[0]);
      await writeFile(join(cursorSkill, "script.sh"), "edited copy");
      expect(await readFile(join(agySkill, "script.sh"), "utf8")).toBe(
        "original",
      );
    }
    await expect(
      readFile(join(agySkill, "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(cursorSkill, "SKILL.md"), "utf8")).toBe(
      roots[0],
    );
    expect(
      await readFile(join(roots[0] ?? "", "same-name", "script.sh"), "utf8"),
    ).toBe("original");
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

test.each([
  ["/root", ["first", "second"]],
  ["/root/workspace", ["first", "second"]],
  ["/root/workspace/second/src", ["second"]],
  ["/root/workspace/first-copy", []],
] as const)(
  "scopes external skills to configured repositories from %s",
  (cwd, visible) => {
    const roots = resolveExternalCodingAgentSkillRoots(
      cwd,
      "parent",
      ["first", "second"],
      {},
      "claude-code",
    );
    expect(
      roots.filter((root) => root !== getSharedBuiltinSkillsDir()),
    ).toEqual(
      visible.flatMap((repo) => [
        join("/root/workspace", repo, ".claude", "skills"),
        join("/root/workspace", repo, ".agents", "skills"),
        join("/root/workspace", repo, ".skills"),
      ]),
    );
  },
);
