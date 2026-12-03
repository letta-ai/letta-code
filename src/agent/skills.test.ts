import { expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { getBundledSkills, getSharedBuiltinSkillsDir } from "./skills";

test("discovers shared and Letta-only skills under their existing IDs", async () => {
  const skills = await getBundledSkills();
  const ids = skills.map(({ id }) => id);
  expect(new Set(ids).size).toBe(skills.length);
  const rootOf = (path: string) => dirname(dirname(path));
  const shared = skills.filter(
    ({ path }) => rootOf(path) === getSharedBuiltinSkillsDir(),
  );
  expect(shared.map(({ id }) => id).sort()).toEqual([
    "image-generation",
    "music-generation",
    "speech-generation",
    "video-generation",
  ]);
  const creatingSkills = skills.find(({ id }) => id === "creating-skills");
  expect(creatingSkills?.path && basename(rootOf(creatingSkills.path))).toBe(
    "letta",
  );
});

test("concurrent discoveries keep bundled skill objects private to their caller", async () => {
  const [first, second] = await Promise.all([
    getBundledSkills(),
    getBundledSkills(),
  ]);
  const changed = first[0];
  const original = second[0];
  expect(changed).toBeDefined();
  expect(original).toBeDefined();
  if (!changed || !original) throw new Error("Expected bundled skills");
  changed.name = "modified by caller";
  changed.tags?.push("modified by caller");
  expect(original.name).not.toBe(changed.name);
  expect(original.tags ?? []).not.toContain("modified by caller");
  expect((await getBundledSkills())[0]).toEqual(original);
});
