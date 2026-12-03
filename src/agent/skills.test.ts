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
