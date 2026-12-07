import { isRecord } from "./type-guards";

export interface ForwardedSkillFile {
  path: string;
  data: string;
  executable?: true;
}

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
