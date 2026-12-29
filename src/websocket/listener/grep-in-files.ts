import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { filePolicyRules, isPathBlocked } from "@/permissions/org-file-policy";
import { searchPolicyFlags } from "@/tools/impl/search-file-policy";
import type { GrepInFilesMatch } from "@/types/protocol_v2";
import { runBoundedChild } from "@/utils/bounded-child";
import { WIRE_LIMITS } from "./outbound-scheduler";

function getRipgrepPath(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const require = createRequire(__filename);
    const rgPackage = require("@vscode/ripgrep");
    return rgPackage.rgPath;
  } catch (_error) {
    return "rg";
  }
}

const rgPath = getRipgrepPath();

interface RipgrepText {
  text: string;
}

interface RipgrepSubmatch {
  match: RipgrepText;
  start: number;
  end: number;
}

interface RipgrepMatchEvent {
  type: "match";
  data: {
    path: RipgrepText;
    lines: RipgrepText;
    line_number: number;
    absolute_offset: number;
    submatches: RipgrepSubmatch[];
  };
}

interface RipgrepContextEvent {
  type: "context";
  data: {
    path: RipgrepText;
    lines: RipgrepText;
    line_number: number;
  };
}

interface RipgrepEndEvent {
  type: "end";
  data: { path: RipgrepText };
}

type RipgrepEvent =
  | RipgrepMatchEvent
  | RipgrepContextEvent
  | RipgrepEndEvent
  | { type: string; data?: unknown };

export interface RunGrepInFilesArgs {
  searchRoot: string;
  query: string;
  isRegex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  glob?: string;
  maxResults: number;
  contextLines: number;
}

export interface RunGrepInFilesResult {
  matches: GrepInFilesMatch[];
  totalMatches: number;
  totalFiles: number;
  truncated: boolean;
}

export async function runGrepInFiles(
  args: RunGrepInFilesArgs,
): Promise<RunGrepInFilesResult> {
  const {
    searchRoot,
    query,
    isRegex,
    caseSensitive,
    wholeWord,
    glob,
    maxResults,
    contextLines,
  } = args;

  const policyFlags = searchPolicyFlags(searchRoot, process.cwd());
  if (!query) {
    return {
      matches: [],
      totalMatches: 0,
      totalFiles: 0,
      truncated: false,
    };
  }

  const rgArgs: string[] = ["--json"];
  if (!isRegex) rgArgs.push("-F");
  if (!caseSensitive) rgArgs.push("-i");
  if (wholeWord) rgArgs.push("-w");
  if (contextLines > 0) {
    rgArgs.push("-C", contextLines.toString());
  }
  if (glob?.trim()) {
    rgArgs.push("--glob", glob.trim());
  }
  rgArgs.push(...policyFlags, "-e", query, "--", searchRoot);

  const stdout = await runRipgrep(rgArgs);

  return parseRipgrepJson(stdout, {
    searchRoot,
    maxResults,
    contextLines,
  });
}

async function runRipgrep(args: string[]): Promise<string> {
  try {
    const stdout = await runBoundedChild(rgPath, args, {
      timeoutMs: 30_000,
      maxBuffer: 50 * 1024 * 1024,
    });
    return stdout.toString();
  } catch (error) {
    if ((error as { code?: number }).code === 1) return "";
    if (error instanceof Error && error.name === "TimeoutError")
      throw new Error("grep_in_files timed out after 30s");
    throw error;
  }
}

interface ParseOpts {
  searchRoot: string;
  maxResults: number;
  contextLines: number;
}

interface LineBuf {
  lineNumber: number;
  text: string;
}

function matchColumn(text: string, byteOffset: number): number {
  let bytes = 0,
    column = 1;
  for (const char of text) {
    if (bytes === byteOffset) break;
    bytes += Buffer.byteLength(char);
    column += char.length;
  }
  return column;
}

function parseRipgrepJson(
  stdout: string,
  opts: ParseOpts,
): RunGrepInFilesResult {
  const { searchRoot, maxResults, contextLines } = opts;

  const matches: GrepInFilesMatch[] = [];
  const filesHit = new Set<string>();
  let totalMatches = 0;
  let bytesLeft = WIRE_LIMITS.SCOPE_BYTES - 8192;
  let truncated = false;
  function displayLine(text: string, matchStart = 0): string {
    const width = 64 * 1024;
    if (text.length <= width) return text;
    truncated = true;
    const start = Math.max(
      0,
      Math.min(matchStart - width / 2, text.length - width),
    );
    const end = start + width;
    const preview = text
      .slice(start, end)
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
    return `${start > 0 ? "…" : ""}${preview}${end < text.length ? "…" : ""}`;
  }
  function addContext(lines: string[], text: string): boolean {
    const display = displayLine(text);
    const bytes = Buffer.byteLength(JSON.stringify(display)) + 1;
    if (bytes > bytesLeft) {
      truncated = true;
      return false;
    }
    bytesLeft -= bytes;
    lines.push(display);
    return true;
  }

  const rules = filePolicyRules();
  let currentFile: string | null = null;
  let blocked = false;
  const ringBefore: LineBuf[] = [];
  const pendingAfters: Array<{
    match: GrepInFilesMatch;
    needed: number;
  }> = [];

  const flushPending = () => {
    pendingAfters.length = 0;
  };

  for (const line of stdout.split("\n")) {
    if (!line) continue;
    let evt: RipgrepEvent;
    try {
      evt = JSON.parse(line) as RipgrepEvent;
    } catch {
      continue;
    }

    if (evt.type === "match" || evt.type === "context") {
      const filePath = (evt as RipgrepMatchEvent | RipgrepContextEvent).data
        .path.text;
      if (currentFile !== filePath) {
        flushPending();
        ringBefore.length = 0;
        currentFile = filePath;
        blocked = !filePath || isPathBlocked(filePath, rules);
      }
      if (blocked) continue;
    }

    if (evt.type === "match") {
      const m = evt as RipgrepMatchEvent;
      const relPath = toRelative(m.data.path.text, searchRoot);
      filesHit.add(relPath);
      totalMatches += 1;

      const first = m.data.submatches[0];
      if (!first) continue;

      const text = stripTrailingNewline(m.data.lines.text);

      if (matches.length < maxResults) {
        const column = matchColumn(text, first.start);
        const matchLen = first.match.text.length;
        const matchRecord: GrepInFilesMatch = {
          path: relPath,
          line: m.data.line_number,
          column,
          column_end: column + matchLen,
          text: displayLine(text, column - 1),
          before: contextLines > 0 ? [] : undefined,
          after: contextLines > 0 ? [] : undefined,
        };
        const bytes = Buffer.byteLength(JSON.stringify(matchRecord)) + 1;
        if (bytes > bytesLeft) {
          truncated = true;
          continue;
        }
        bytesLeft -= bytes;
        if (matchRecord.before) {
          for (const context of ringBefore) {
            if (!addContext(matchRecord.before, context.text)) break;
          }
        }
        matches.push(matchRecord);
        if (contextLines > 0) {
          pendingAfters.push({ match: matchRecord, needed: contextLines });
        }
      }
      continue;
    }

    if (evt.type === "context") {
      const c = evt as RipgrepContextEvent;
      const text = stripTrailingNewline(c.data.lines.text);

      if (pendingAfters.length > 0) {
        for (let i = pendingAfters.length - 1; i >= 0; i -= 1) {
          const p = pendingAfters[i];
          if (!p || !p.match.after) continue;
          if (!addContext(p.match.after, text)) {
            pendingAfters.splice(i, 1);
            continue;
          }
          p.needed -= 1;
          if (p.needed === 0) {
            pendingAfters.splice(i, 1);
          }
        }
      }

      if (contextLines > 0) {
        ringBefore.push({
          lineNumber: c.data.line_number,
          text,
        });
        if (ringBefore.length > contextLines) {
          ringBefore.shift();
        }
      }
      continue;
    }

    if (evt.type === "end") {
      flushPending();
      ringBefore.length = 0;
      currentFile = null;
    }
  }

  return {
    matches,
    totalMatches,
    totalFiles: filesHit.size,
    truncated: truncated || totalMatches > matches.length,
  };
}

function stripTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

function toRelative(absPath: string, root: string): string {
  const rel = path.relative(root, absPath);
  return rel || path.basename(absPath);
}
