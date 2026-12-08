import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveGlobalConfigDir } from "./settings-path";
import { isRecord } from "./type-guards";

export interface ForwardedSkillFile {
  path: string;
  data: string;
  executable?: true;
}

export const SUBAGENT_FORWARDED_SKILLS_ENV = "LETTA_SUBAGENT_FORWARDED_SKILLS";
export const MAX_FORWARDED_SKILL_BYTES = 3 * 1024 * 1024;
export const MAX_FORWARDED_SKILL_FILES = 512;

export function isForwardedSkillPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) <= 512 &&
    value
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          Buffer.byteLength(part) <= 255 &&
          !/[\\:<>"|?*\p{Cc}]/u.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(
            part,
          ),
      )
  );
}

export function isForwardedSkillFiles(
  value: unknown,
): value is ForwardedSkillFile[] {
  if (!Array.isArray(value) || value.length > MAX_FORWARDED_SKILL_FILES)
    return false;
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of value) {
    if (
      !isRecord(file) ||
      Object.keys(file).some(
        (key) => key !== "path" && key !== "data" && key !== "executable",
      ) ||
      !isForwardedSkillPath(file.path) ||
      !file.path.includes("/") ||
      typeof file.data !== "string" ||
      (file.executable !== undefined && file.executable !== true)
    )
      return false;
    const length = file.data.length;
    const padding = file.data.endsWith("==")
      ? 2
      : file.data.endsWith("=")
        ? 1
        : 0;
    bytes += (length / 4) * 3 - padding;
    if (
      bytes > MAX_FORWARDED_SKILL_BYTES ||
      length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]|=[^=]|={3}/.test(file.data)
    )
      return false;
    const path = file.path.normalize("NFC").toLowerCase();
    if (seen.has(path)) return false;
    seen.add(path);
  }
  return true;
}

export function forwardedSkillsRoot(id: string): string {
  return join(resolveGlobalConfigDir(), "native-session-skills", id);
}

export async function stageForwardedSkills(
  files: ForwardedSkillFile[] | undefined,
  directory?: string,
) {
  if (!files?.length) return undefined;
  if (!isForwardedSkillFiles(files))
    throw new Error("Invalid forwarded skill files");

  const id = randomUUID();
  const root = directory ? join(directory, id) : forwardedSkillsRoot(id);
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    for (const file of files) {
      const path = join(root, file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(file.data, "base64"), {
        flag: "wx",
        mode: file.executable ? 0o700 : 0o600,
      });
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  let retained = false;
  return {
    id,
    retain: () => {
      retained = true;
    },
    async [Symbol.asyncDispose]() {
      if (!retained) await cleanup();
    },
  };
}
