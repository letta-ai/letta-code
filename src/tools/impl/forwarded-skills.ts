import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { discoverClientSideSkills } from "@/agent/client-skills";
import { getSkillsDirectory } from "@/agent/context";
import { filePolicyRules, isPathBlocked } from "@/permissions/org-file-policy";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import {
  type ForwardedSkillFile,
  isForwardedSkillFiles,
  isForwardedSkillPath,
  MAX_FORWARDED_SKILL_BYTES,
  MAX_FORWARDED_SKILL_FILES,
} from "@/utils/forwarded-skill-files";

const MAX_SKILLS = 32;
const SIZE_ERROR = "Requested skills are too large to forward";

export async function collectForwardedSkills(
  names: unknown,
  agentId: string,
  preserveSkillIds = false,
): Promise<ForwardedSkillFile[] | undefined> {
  if (names === undefined) return undefined;
  if (!Array.isArray(names) || names.length > MAX_SKILLS)
    throw new Error(
      `skills must be an array of up to ${MAX_SKILLS} skill names`,
    );
  if (!names.every(isForwardedSkillPath)) throw new Error("Invalid skill name");
  if (!names.length) return undefined;

  const { skills } = await discoverClientSideSkills({
    agentId,
    workingDirectory: getCurrentWorkingDirectory(),
    skillsDirectory: getSkillsDirectory() ?? process.env.LETTA_SKILLS_DIRECTORY,
  });
  const rules = filePolicyRules();
  const files: ForwardedSkillFile[] = [];
  const directoryNames = new Set<string>();
  let bytes = 0;
  let entries = 0;

  async function collectDirectory(
    source: string,
    prefix: string,
    top: boolean,
    original: string,
  ) {
    if (isPathBlocked(original, rules)) return;
    if ((await realpath(source)) !== source)
      throw new Error("Cannot forward a linked skill resource");
    const children = await readdir(source, { withFileTypes: true });
    entries += children.length;
    if (entries > MAX_FORWARDED_SKILL_FILES * 2) throw new Error(SIZE_ERROR);
    if (
      !top &&
      children.some((child) => child.name.toUpperCase() === "SKILL.MD")
    )
      return;

    for (const child of children) {
      if (
        child.name.toLowerCase() === ".git" ||
        (!child.isDirectory() && !child.isFile())
      )
        continue;
      const path = `${prefix}/${child.name}`;
      if (!isForwardedSkillPath(path))
        throw new Error("Invalid skill resource path");
      const absolutePath = join(source, child.name);
      const originalPath = join(original, child.name);
      if (isPathBlocked(originalPath, rules)) continue;
      if (child.isDirectory()) {
        await collectDirectory(absolutePath, path, false, originalPath);
        continue;
      }

      if (files.length >= MAX_FORWARDED_SKILL_FILES)
        throw new Error(SIZE_ERROR);
      const handle = await open(
        absolutePath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error("Invalid skill resource");
        const { size, mode } = stat;
        if (bytes + size > MAX_FORWARDED_SKILL_BYTES)
          throw new Error(SIZE_ERROR);
        const buffer = Buffer.alloc(size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(
            buffer,
            offset,
            buffer.length - offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== size)
          throw new Error("Skill resource changed while forwarding");
        bytes += size;
        files.push({
          path:
            top && child.name.toUpperCase() === "SKILL.MD"
              ? `${prefix}/SKILL.md`
              : path,
          data: buffer.subarray(0, size).toString("base64"),
          ...(mode & 0o111 ? { executable: true } : {}),
        });
      } finally {
        await handle.close();
      }
    }
  }

  for (const name of new Set<string>(names)) {
    const skill = skills.find((candidate) => candidate.id === name);
    if (!skill) throw new Error(`Skill "${name}" not found`);
    const directory = preserveSkillIds
      ? name
      : name.slice(name.lastIndexOf("/") + 1);
    const key = directory.normalize("NFC").toLowerCase();
    if (directoryNames.has(key))
      throw new Error("Requested skills have conflicting names");
    directoryNames.add(key);
    const start = files.length;
    await collectDirectory(
      await realpath(dirname(skill.path)),
      directory,
      true,
      dirname(skill.path),
    );
    if (
      !files.slice(start).some((file) => file.path === `${directory}/SKILL.md`)
    )
      throw new Error(`Could not forward skill "${name}"`);
  }
  if (!isForwardedSkillFiles(files))
    throw new Error("Invalid or oversized skill files");
  return files;
}
