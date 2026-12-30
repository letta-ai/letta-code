import { constants, type Dirent } from "node:fs";
import { access, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { getCurrentAgentId } from "@/agent/context";
import { detectMemoryFormat } from "@/agent/memory-format";
import { getActiveMemoryDirectory } from "@/agent/memory-runtime";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import {
  assertPathAllowed,
  filePolicyRules,
  isPathBlocked,
} from "@/permissions/org-file-policy";
import { parseFrontmatter } from "@/utils/frontmatter";
import { isMemoryUnavailable } from "@/utils/memory-access";
import {
  latestMemoryMtime,
  memoryEditDate,
  memoryEditTimes,
  memoryLineDates,
} from "./memory-last-edited";
import { LIMITS, truncateByChars } from "./truncation.js";
import { validateRequiredParams } from "./validation.js";

const INDEX = "MEMORY.md";

interface MemoryArgs {
  path: string;
}

export function resolveMemoryToolDirectory(
  agentId?: string | null,
): string | null {
  try {
    const id = agentId === undefined ? getCurrentAgentId() : agentId;
    const memoryDir = id ? getActiveMemoryDirectory(id) : undefined;
    return memoryDir && detectMemoryFormat(memoryDir, false) === "memfs-v2"
      ? memoryDir
      : null;
  } catch {
    return null;
  }
}

const MAX_FILE_BYTES = 10 * 1024 ** 2;
const PREVIEW_BYTES = LIMITS.READ_OUTPUT_CHARS * 4;
export const MEMORY_STALENESS_REMINDER = `\n\n${SYSTEM_REMINDER_OPEN}\nMemory notes can go stale, and older summaries often lag newer entries or recent activity. Before acting on or repeating anything from memory that can be verified (especially fast-moving state like status, ownership, configs, code, or tickets), check newer entries and verify against the live source.\n${SYSTEM_REMINDER_CLOSE}`;

async function readPreview(root: string, path: string, relPath?: string) {
  assertPathAllowed(path);
  const target = await realpath(path);
  if (!target.startsWith(root + sep))
    throw new Error(`Invalid memory path: ${relPath ?? path}`);
  const file = await open(
    target,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Not a memory file: ${path}`);
    if (relPath && info.size > MAX_FILE_BYTES)
      throw new Error(
        `${relPath} is too large: ${info.size} bytes (max ${MAX_FILE_BYTES} bytes).`,
      );
    const buffer = Buffer.alloc(Math.min(info.size, PREVIEW_BYTES));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (relPath && buffer.subarray(0, Math.min(8_000, length)).includes(0))
      throw new Error(
        `${relPath} is not a text file. Use Read on ${path} instead.`,
      );
    const clipped = info.size > length;
    const content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      buffer.subarray(0, length),
      { stream: clipped },
    );
    return { content, clipped, mtime: info.mtimeMs };
  } finally {
    await file.close();
  }
}

function description(content: string, index = false): string | undefined {
  const { frontmatter, body } = parseFrontmatter(content);
  const value = frontmatter.description;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!index) return undefined;
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.trim();
    if (!text || /^(#|[-*+] |\d+\. |\||```|<)/.test(text)) continue;
    const paragraph = text
      .replace(/\s*\n\s*/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    return paragraph.length > 300 ? `${paragraph.slice(0, 297)}...` : paragraph;
  }
  return undefined;
}

function isHidden(name: string): boolean {
  return name.startsWith(".");
}

async function findByBasename(
  dir: string,
  name: string,
  signal: AbortSignal,
  root = dir,
  found: string[] = [],
  rules = filePolicyRules(),
): Promise<string[]> {
  for await (const entry of await opendir(dir)) {
    signal.throwIfAborted();
    if (found.length >= 5) break;
    if (isHidden(entry.name) || (dir === root && entry.name === "skills")) {
      continue;
    }
    const path = join(dir, entry.name);
    if (isPathBlocked(path, rules)) continue;
    if (entry.isDirectory())
      await findByBasename(path, name, signal, root, found, rules);
    else if (entry.isFile() && entry.name === name && dir !== root) {
      found.push(
        path
          .slice(root.length + 1)
          .split(sep)
          .join("/"),
      );
    }
  }
  return found;
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function descriptionAttr(description: string | undefined): string {
  return description
    ? ` description="${escapeXmlText(description).replace(/"/g, "&quot;")}"`
    : "";
}

function memoryAge(date: string, now = new Date()): string {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const diffDays = (today - Date.parse(date)) / 86_400_000;
  return diffDays <= 0 ? "today" : `${diffDays}d ago`;
}

function lastEditedAttr(time: number, now: Date): string {
  const date = memoryEditDate(time);
  return date ? ` last_edited="${date} (${memoryAge(date, now)})"` : "";
}

function clampContent(
  content: string,
  fullPath: string,
  maxChars: number,
  clipped: boolean,
  dates: string[] = [],
  now = new Date(),
): string {
  const lines = content.trimEnd().split("\n");
  const shown = lines.slice(0, LIMITS.READ_MAX_LINES);
  const frontmatterEnd =
    dates.length && shown[0]?.trim() === "---"
      ? lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---")
      : -1;
  let previousDate = "";
  let longLines = false;
  let result = shown
    .map((line, index) => {
      const date = dates[index];
      const mark =
        date && index > frontmatterEnd && line.trim() && date !== previousDate;
      const prefix = mark ? `[${date}, ${memoryAge(date, now)}] ` : "";
      if (mark) previousDate = date;
      const limit = LIMITS.READ_MAX_CHARS_PER_LINE - prefix.length;
      if (line.length <= limit) return prefix + line;
      longLines = true;
      return `${prefix}${line.slice(0, limit)}... [line truncated]`;
    })
    .join("\n");

  const byTotal = result.length > maxChars;
  if (byTotal) result = truncateByChars(result, maxChars, "Memory").content;

  const byLines = shown.length < lines.length;
  const notices: string[] = [];
  if (clipped) {
    notices.push(
      "[File exceeds the Memory preview limit. Use Read with offset and limit on the full file to read other sections.]",
    );
  } else if (byLines) {
    notices.push(
      `[File truncated: showing lines 1-${shown.length} of ${lines.length} total lines. Use Read with offset and limit on the full file to read other sections.]`,
    );
  }
  if (longLines) {
    notices.push(
      `[Some lines exceeded ${LIMITS.READ_MAX_CHARS_PER_LINE.toLocaleString()} characters and were truncated.]`,
    );
  }
  if (byTotal) {
    notices.push(
      "[Use Read with offset and limit on the full file to read it in smaller sections.]",
    );
  }
  if (notices.length) notices.push(`[Full file: ${fullPath}]`);
  return notices.length ? `${result}\n\n${notices.join("\n\n")}` : result;
}

async function renderDirectory(
  memoryDir: string,
  relPath: string,
  fullPath: string,
  root: string,
  signal: AbortSignal,
): Promise<string> {
  const rules = filePolicyRules();
  const entries: Dirent[] = [];
  const unseen = new Set<string>();
  for await (const entry of await opendir(fullPath)) {
    signal.throwIfAborted();
    if (
      isHidden(entry.name) ||
      (rules.length && isPathBlocked(join(fullPath, entry.name), rules)) ||
      !(entry.isDirectory() || (entry.isFile() && entry.name !== INDEX))
    )
      continue;
    entries.push(entry);
    unseen.add(entry.name);
  }
  const edited = await memoryEditTimes(fullPath, unseen, signal);
  const shown: { entry: Dirent; time: number }[] = [];
  for (const [i, entry] of entries.entries()) {
    if (i % 512 === 0) {
      await setImmediate();
      signal.throwIfAborted();
    }
    const time = edited
      ? (edited.get(entry.name) ?? 0)
      : await latestMemoryMtime(join(fullPath, entry.name), signal);
    const position = shown.findIndex(
      (other) =>
        time > other.time ||
        (time === other.time && entry.name.localeCompare(other.entry.name) < 0),
    );
    if (position >= 0) shown.splice(position, 0, { entry, time });
    else if (shown.length < LIMITS.MEMORY_MAX_ENTRIES)
      shown.push({ entry, time });
    if (shown.length > LIMITS.MEMORY_MAX_ENTRIES) shown.pop();
  }

  const now = new Date();
  const fileLines: string[] = [];
  const dirLines: string[] = [];
  for (const { entry, time } of shown) {
    const directory = entry.isDirectory();
    let summary: string | undefined;
    if (directory || extname(entry.name) === ".md") {
      try {
        const path = join(fullPath, entry.name, directory ? INDEX : "");
        summary = description(
          (await readPreview(root, path)).content,
          directory,
        );
      } catch {}
    }
    const tag = directory ? "directory" : "file";
    (directory ? dirLines : fileLines).push(
      `  <${tag}${lastEditedAttr(time, now)}${descriptionAttr(summary)}>${escapeXmlText(`${relPath}/${entry.name}`)}</${tag}>`,
    );
  }

  const tail = [
    `Memory directory: ${memoryDir}`,
    "Paths in this memory are relative to the memory directory.",
  ];
  if (fileLines.length) {
    tail.push("", "<memory_files>", ...fileLines, "</memory_files>");
  }
  if (dirLines.length) {
    tail.push("", "<deferred-memory>", ...dirLines, "</deferred-memory>");
  }
  if (entries.length > LIMITS.MEMORY_MAX_ENTRIES) {
    tail.push(
      `[Output truncated: showing ${LIMITS.MEMORY_MAX_ENTRIES.toLocaleString()} of ${entries.length.toLocaleString()} entries.]`,
      `[Full listing: ${fullPath}]`,
    );
  }
  const tailText = tail.join("\n");

  const indexPath = join(fullPath, INDEX);
  const open = `<memory_content path="${escapeXmlText(relPath).replace(/"/g, "&quot;")}">`;
  let close = "</memory_content>";
  let head: string;
  try {
    const { content, clipped } = await readPreview(root, indexPath);
    close += MEMORY_STALENESS_REMINDER;
    const budget = Math.max(
      2_000,
      LIMITS.READ_OUTPUT_CHARS -
        tailText.length -
        open.length -
        close.length -
        16,
    );
    head = clampContent(content, indexPath, budget, clipped);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    head = `<note>No ${INDEX} index in this directory.</note>`;
  }
  return `${open}\n${head}\n\n${tailText}\n${close}`;
}

async function renderFile(
  root: string,
  relPath: string,
  fullPath: string,
  signal: AbortSignal,
): Promise<string> {
  const { content, clipped, mtime } = await readPreview(
    root,
    fullPath,
    relPath,
  );
  const name = basename(fullPath);
  const [edited, dates] = await Promise.all([
    memoryEditTimes(dirname(fullPath), new Set([name]), signal),
    extname(relPath) === ".md"
      ? memoryLineDates(root, relPath, mtime, LIMITS.READ_MAX_LINES, signal)
      : [],
  ]);
  const now = new Date();
  const time = edited?.get(name) ?? mtime;
  const open = `<memory_content path="${escapeXmlText(relPath).replace(/"/g, "&quot;")}"${lastEditedAttr(time, now)}${descriptionAttr(description(content))}>`;
  const close = `</memory_content>${MEMORY_STALENESS_REMINDER}`;
  return `${open}\n${clampContent(content, fullPath, LIMITS.READ_OUTPUT_CHARS - open.length - close.length - 2, clipped, dates, now)}\n${close}`;
}

export async function memory(args: MemoryArgs): Promise<{ content: string }> {
  const agentId = getCurrentAgentId();
  if (agentId && isMemoryUnavailable(agentId)) {
    return { content: "Memory is not available on this machine." };
  }
  validateRequiredParams(args, ["path"], "Memory");
  const memoryDir = resolveMemoryToolDirectory();
  if (!memoryDir) {
    throw new Error(
      "Memory() is only available for agents with a MemFS v2 memory directory.",
    );
  }

  const raw = String(args.path).trim();
  const relPath = raw
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!relPath || relPath === "." || relPath === INDEX) {
    throw new Error(
      "The memory root is already in your context. Pass a directory from <deferred-memory>.",
    );
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new Error(
      'Paths are relative to the memory directory, e.g. "projects".',
    );
  }
  const segments = relPath.split("/");
  if (segments.some((s) => s === ".." || s === "" || isHidden(s))) {
    throw new Error(`Invalid memory path: ${raw}`);
  }
  if (segments[0] === "skills") {
    throw new Error(
      `skills/ is reserved for skills. Use Skill("${segments[1] ?? "<name>"}").`,
    );
  }

  const fullPath = join(memoryDir, ...segments);
  assertPathAllowed(fullPath);
  const signal = AbortSignal.timeout(30_000);
  const realRoot = await realpath(memoryDir);
  const realTarget = await realpath(fullPath).catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  });
  if (!realTarget) {
    const candidates =
      !relPath.endsWith(".md") &&
      !isPathBlocked(`${fullPath}.md`) &&
      (await access(`${fullPath}.md`).then(
        () => true,
        () => false,
      ))
        ? [`${relPath}.md`]
        : await findByBasename(
            memoryDir,
            segments[segments.length - 1] ?? relPath,
            signal,
          );
    const hint = candidates.length
      ? ` Did you mean ${candidates.join(" or ")}? Paths are relative to the memory directory.`
      : "";
    throw new Error(`No memory at ${relPath}.${hint}`);
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error(`Invalid memory path: ${raw}`);
  }

  const info = await stat(realTarget);
  if (segments.length === 1 && info.isFile()) {
    throw new Error(
      `${relPath} is root core memory and is already in your context.`,
    );
  }
  if (info.isDirectory()) {
    return {
      content: await renderDirectory(
        memoryDir,
        relPath,
        realTarget,
        realRoot,
        signal,
      ),
    };
  }
  if (!info.isFile()) {
    throw new Error(`Not a memory file or directory: ${relPath}`);
  }
  return {
    content: await renderFile(realRoot, relPath, fullPath, signal),
  };
}
