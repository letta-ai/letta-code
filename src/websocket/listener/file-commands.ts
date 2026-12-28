import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import type WebSocket from "ws";
import {
  assertPathAllowed,
  filePolicyRules,
  isPathBlocked,
} from "@/permissions/org-file-policy";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import { debugLog, debugWarn } from "@/utils/debug";
import { writeUtf8Text } from "@/utils/text-files";
import { readFileReply } from "./file-reply";
import { runGrepInFiles } from "./grep-in-files";
import {
  isEditFileCommand,
  isFileOpsCommand,
  isGetTreeCommand,
  isGrepInFilesCommand,
  isListInDirectoryCommand,
  isReadFileCommand,
  isSearchFilesCommand,
  isUnwatchFileCommand,
  isWatchFileCommand,
  isWriteFileCommand,
} from "./protocol-inbound";
import {
  assertToolFilePathAllowed,
  writeBase64File,
  writeUtf8FileViaTools,
} from "./write-file-command";

const logFileCommand = debugLog.bind(null, "file-commands");
const warnFileCommand = debugWarn.bind(null, "file-commands");
type SafeSocketSend = (
  socket: WebSocket,
  payload: unknown,
  errorType: string,
  context: string,
) => boolean;
type RunDetachedListenerTask = (
  commandName: string,
  task: () => Promise<void>,
) => void;
function trackListenerError(
  errorType: string,
  error: unknown,
  context: string,
): void {
  trackBoundaryError({
    errorType,
    error,
    context,
  });
}
const DIR_LISTING_IGNORED_NAMES = new Set([".DS_Store", ".git", "Thumbs.db"]);

const RECURSIVE_IGNORED_NAMES = new Set([
  ...DIR_LISTING_IGNORED_NAMES,
  ".cache",
  ".letta",
  ".next",
  ".nuxt",
  ".tox",
  ".venv",
  "bower_components",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv",
  "__pycache__",
]);

const PROTECTED_HOME_NAMES = new Set([
  "applications",
  "desktop",
  "documents",
  "downloads",
  "library",
  "movies",
  "music",
  "pictures",
  "public",
]);

const MAX_SEARCH_VISITED_ENTRIES = 50_000;
const MAX_TREE_ENTRIES = 5_000;
const MAX_SEARCH_RESULTS = 200;

interface IgnoreConfig {
  nameMatchers: picomatch.Matcher[];
  pathMatchers: picomatch.Matcher[];
}

const ignoreConfigCache = new Map<string, IgnoreConfig>();

interface DirListing {
  folders: string[];
  files: string[];
}

interface TreeEntry {
  path: string;
  type: "file" | "dir";
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function normalizeAbsPath(value: string): string {
  return path.resolve(value);
}

function isWithinOrEqual(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function getHomeDirectory(): string {
  return normalizeAbsPath(process.env.HOME || homedir());
}

function isHomeDirectory(absPath: string): boolean {
  return normalizeAbsPath(absPath) === getHomeDirectory();
}

function getProtectedHomeSegment(absPath: string): string | null {
  const home = getHomeDirectory();
  const target = normalizeAbsPath(absPath);
  if (!isWithinOrEqual(home, target)) return null;
  const relative = path.relative(home, target);
  if (!relative) return null;
  const [firstSegment] = relative.split(path.sep);
  const normalized = firstSegment?.toLowerCase();
  return normalized && PROTECTED_HOME_NAMES.has(normalized) ? normalized : null;
}

function shouldSkipProtectedHomePath(root: string, absPath: string): boolean {
  const protectedSegment = getProtectedHomeSegment(absPath);
  if (!protectedSegment) return false;

  return getProtectedHomeSegment(root) !== protectedSegment;
}

function parseLettaIgnore(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 && !line.startsWith("#") && !line.startsWith("!"),
    );
}

async function getIgnoreConfig(root: string): Promise<IgnoreConfig> {
  const absRoot = normalizeAbsPath(root);
  const ignorePath = path.join(absRoot, ".letta", ".lettaignore");
  if (isPathBlocked(ignorePath)) return { nameMatchers: [], pathMatchers: [] };
  const cached = ignoreConfigCache.get(absRoot);
  if (cached) return cached;

  let patterns: string[] = [];
  try {
    const content = await readFile(ignorePath, "utf-8");
    patterns = parseLettaIgnore(content);
  } catch {
    patterns = [];
  }

  const config: IgnoreConfig = { nameMatchers: [], pathMatchers: [] };
  for (const raw of patterns) {
    const normalized = raw.replace(/\/$/, "");
    if (!normalized) continue;
    if (normalized.includes("/")) {
      config.pathMatchers.push(picomatch(normalized, { dot: true }));
    } else {
      config.nameMatchers.push(
        picomatch(normalized, { dot: true, nocase: true }),
      );
    }
  }

  ignoreConfigCache.set(absRoot, config);
  return config;
}

function isAlwaysExcludedRelativePath(relativePath: string): boolean {
  return (
    relativePath === ".letta/worktrees" ||
    relativePath.startsWith(".letta/worktrees/")
  );
}

function shouldSkipEntry(options: {
  ignore: IgnoreConfig;
  root: string;
  absPath: string;
  name: string;
  isDirectory: boolean;
  recursive: boolean;
}): boolean {
  const { root, absPath, name, isDirectory, recursive } = options;
  const relativePath = toPosixPath(
    path.relative(normalizeAbsPath(root), absPath),
  );

  if (DIR_LISTING_IGNORED_NAMES.has(name)) return true;
  if (isAlwaysExcludedRelativePath(relativePath)) return true;
  if (recursive && isDirectory && RECURSIVE_IGNORED_NAMES.has(name))
    return true;
  if (shouldSkipProtectedHomePath(root, absPath)) return true;

  const { nameMatchers, pathMatchers } = options.ignore;
  if (nameMatchers.some((matcher) => matcher(name))) return true;
  if (relativePath && pathMatchers.some((matcher) => matcher(relativePath))) {
    return true;
  }

  return false;
}

async function listDirectoryDirect(
  absDir: string,
  root: string,
  includeFiles: boolean,
  options: { recursive?: boolean } = {},
): Promise<DirListing> {
  assertPathAllowed(absDir);
  if (shouldSkipProtectedHomePath(root, absDir)) {
    return { folders: [], files: [] };
  }

  const entries = await readdir(absDir, { withFileTypes: true });
  const ignore = await getIgnoreConfig(root);
  const rules = filePolicyRules();
  const folders: string[] = [];
  const files: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const absPath = path.join(absDir, entry.name);
    if (
      isPathBlocked(absPath, rules) ||
      shouldSkipEntry({
        ignore,
        root,
        absPath,
        name: entry.name,
        isDirectory: entry.isDirectory(),
        recursive: options.recursive ?? false,
      })
    ) {
      continue;
    }

    if (entry.isDirectory()) {
      folders.push(entry.name);
    } else if (includeFiles) {
      files.push(entry.name);
    }
  }

  return {
    folders: folders.sort((a, b) => a.localeCompare(b)),
    files: includeFiles ? files.sort((a, b) => a.localeCompare(b)) : [],
  };
}

async function searchFilesDirect(options: {
  root: string;
  query: string;
  maxResults: number;
}): Promise<TreeEntry[]> {
  const root = normalizeAbsPath(options.root);
  assertPathAllowed(root);
  const query = options.query.trim().toLowerCase();
  const maxResults = Math.max(
    1,
    Math.min(options.maxResults, MAX_SEARCH_RESULTS),
  );

  const addIfMatch = (results: TreeEntry[], entry: TreeEntry): boolean => {
    if (!query || entry.path.toLowerCase().includes(query)) {
      results.push(entry);
      return results.length >= maxResults;
    }
    return false;
  };

  const results: TreeEntry[] = [];

  if (isHomeDirectory(root)) {
    const listing = await listDirectoryDirect(root, root, true, {
      recursive: false,
    });
    for (const folder of listing.folders) {
      if (addIfMatch(results, { path: folder, type: "dir" })) return results;
    }
    for (const file of listing.files) {
      if (addIfMatch(results, { path: file, type: "file" })) return results;
    }
    return results;
  }

  const queue: string[] = [root];
  let qi = 0;
  let visited = 0;

  while (qi < queue.length && visited < MAX_SEARCH_VISITED_ENTRIES) {
    const dir = queue[qi++];
    if (!dir) break;

    let listing: DirListing;
    try {
      listing = await listDirectoryDirect(dir, root, true, { recursive: true });
    } catch {
      continue;
    }

    for (const folder of listing.folders) {
      visited += 1;
      const absPath = path.join(dir, folder);
      const relPath = toPosixPath(path.relative(root, absPath));
      if (addIfMatch(results, { path: relPath, type: "dir" })) return results;
      queue.push(absPath);
    }

    for (const file of listing.files) {
      visited += 1;
      const relPath = toPosixPath(path.relative(root, path.join(dir, file)));
      if (addIfMatch(results, { path: relPath, type: "file" })) return results;
    }
  }

  return results;
}

async function getTreeDirect(options: {
  root: string;
  depth: number;
}): Promise<{ entries: TreeEntry[]; hasMoreDepth: boolean }> {
  const root = normalizeAbsPath(options.root);
  assertPathAllowed(root);
  const maxDepth = Math.max(0, options.depth);
  const entries: TreeEntry[] = [];
  let hasMoreDepth = false;

  if (maxDepth === 0 || shouldSkipProtectedHomePath(root, root)) {
    return { entries, hasMoreDepth };
  }

  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: root, relDir: "", depth: 0 },
  ];
  let qi = 0;

  while (qi < queue.length) {
    const item = queue[qi++];
    if (!item) break;
    if (item.depth >= maxDepth) {
      if (item.relDir !== "") hasMoreDepth = true;
      continue;
    }

    let listing: DirListing;
    try {
      listing = await listDirectoryDirect(item.absDir, root, true, {
        recursive: true,
      });
    } catch {
      continue;
    }

    for (const folder of listing.folders) {
      const entryRel = item.relDir === "" ? folder : `${item.relDir}/${folder}`;
      entries.push({ path: entryRel, type: "dir" });
      if (entries.length >= MAX_TREE_ENTRIES) {
        hasMoreDepth = true;
        return { entries, hasMoreDepth };
      }
      queue.push({
        absDir: path.join(item.absDir, folder),
        relDir: entryRel,
        depth: item.depth + 1,
      });
    }

    for (const file of listing.files) {
      const entryRel = item.relDir === "" ? file : `${item.relDir}/${file}`;
      entries.push({ path: entryRel, type: "file" });
      if (entries.length >= MAX_TREE_ENTRIES) {
        hasMoreDepth = true;
        return { entries, hasMoreDepth };
      }
    }
  }

  return { entries, hasMoreDepth };
}

export function createFileCommandSession(params: {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
}): {
  handle: (parsed: unknown) => boolean;
  dispose: () => void;
} {
  const { socket, safeSocketSend, runDetachedListenerTask } = params;

  let activeReads = 0;
  const fileWatchers = new Map<
    string,
    { watcher: import("node:fs").FSWatcher; refCount: number }
  >();
  const watchDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const cancelledWatches = new Set<string>();

  const dispose = (): void => {
    for (const { watcher } of fileWatchers.values()) {
      watcher.close();
    }
    fileWatchers.clear();

    for (const timer of watchDebounceTimers.values()) {
      clearTimeout(timer);
    }
    watchDebounceTimers.clear();
    cancelledWatches.clear();
  };

  const handle = (parsed: unknown): boolean => {
    if (isSearchFilesCommand(parsed)) {
      runDetachedListenerTask("search_files", async () => {
        try {
          const files = await searchFilesDirect({
            root: parsed.cwd ?? process.cwd(),
            query: parsed.query,
            maxResults: parsed.max_results ?? 5,
          });
          safeSocketSend(
            socket,
            {
              type: "search_files_response",
              request_id: parsed.request_id,
              files,
              success: true,
            },
            "listener_search_files_send_failed",
            "listener_search_files",
          );
        } catch (error) {
          trackListenerError(
            "listener_search_files_failed",
            error,
            "listener_file_search",
          );
          safeSocketSend(
            socket,
            {
              type: "search_files_response",
              request_id: parsed.request_id,
              files: [],
              success: false,
              error:
                error instanceof Error
                  ? error.message
                  : "Failed to search files",
            },
            "listener_search_files_send_failed",
            "listener_search_files",
          );
        }
      });
      return true;
    }

    if (isGrepInFilesCommand(parsed)) {
      runDetachedListenerTask("grep_in_files", async () => {
        try {
          const searchRoot = normalizeAbsPath(parsed.cwd ?? process.cwd());
          assertPathAllowed(searchRoot);
          const { matches, totalMatches, totalFiles, truncated } =
            isHomeDirectory(searchRoot)
              ? {
                  matches: [],
                  totalMatches: 0,
                  totalFiles: 0,
                  truncated: false,
                }
              : await runGrepInFiles({
                  searchRoot,
                  query: parsed.query,
                  isRegex: parsed.is_regex ?? false,
                  caseSensitive: parsed.case_sensitive ?? false,
                  wholeWord: parsed.whole_word ?? false,
                  glob: parsed.glob,
                  maxResults: parsed.max_results ?? 500,
                  contextLines: parsed.context_lines ?? 2,
                });

          if (
            !safeSocketSend(
              socket,
              {
                type: "grep_in_files_response",
                request_id: parsed.request_id,
                success: true,
                matches,
                total_matches: totalMatches,
                total_files: totalFiles,
                truncated,
              },
              "listener_grep_in_files_send_failed",
              "listener_grep_in_files",
            )
          )
            throw new Error("Grep reply exceeds the available wire budget");
        } catch (error) {
          trackListenerError(
            "listener_grep_in_files_failed",
            error,
            "listener_grep_in_files",
          );
          safeSocketSend(
            socket,
            {
              type: "grep_in_files_response",
              request_id: parsed.request_id,
              success: false,
              matches: [],
              total_matches: 0,
              total_files: 0,
              truncated: false,
              error:
                error instanceof Error
                  ? error.message.slice(0, 1024)
                  : "Failed to search file contents",
            },
            "listener_grep_in_files_send_failed",
            "listener_grep_in_files",
          );
        }
      });
      return true;
    }

    if (isListInDirectoryCommand(parsed)) {
      logFileCommand(
        `[Listen] Received list_in_directory command: path=${parsed.path}`,
      );
      runDetachedListenerTask("list_in_directory", async () => {
        try {
          logFileCommand(`[Listen] Reading directory: ${parsed.path}`);
          const { folders: allFolders, files: allFiles } =
            await listDirectoryDirect(
              parsed.path,
              parsed.path,
              !!parsed.include_files,
            );

          const total = allFolders.length + allFiles.length;
          const offset = parsed.offset ?? 0;
          const limit = parsed.limit ?? total;

          const combined = [...allFolders, ...allFiles];
          const page = combined.slice(offset, offset + limit);
          const folderSet = new Set(allFolders);
          const folders = page.filter((name) => folderSet.has(name));
          const files = page.filter((name) => !folderSet.has(name));

          const response: Record<string, unknown> = {
            type: "list_in_directory_response",
            path: parsed.path,
            folders,
            hasMore: offset + limit < total,
            total,
            success: true,
            ...(parsed.request_id ? { request_id: parsed.request_id } : {}),
          };
          if (parsed.include_files) {
            response.files = files;
          }
          logFileCommand(
            `[Listen] Sending list_in_directory_response: ${folders.length} folders, ${files?.length ?? 0} files`,
          );
          safeSocketSend(
            socket,
            response,
            "listener_list_directory_send_failed",
            "listener_list_in_directory",
          );
        } catch (err) {
          trackListenerError(
            "listener_list_directory_failed",
            err,
            "listener_file_browser",
          );
          warnFileCommand(
            `[Listen] list_in_directory error: ${err instanceof Error ? err.message : "Unknown error"}`,
          );
          safeSocketSend(
            socket,
            {
              type: "list_in_directory_response",
              path: parsed.path,
              folders: [],
              hasMore: false,
              success: false,
              error:
                err instanceof Error ? err.message : "Failed to list directory",
              ...(parsed.request_id ? { request_id: parsed.request_id } : {}),
            },
            "listener_list_directory_send_failed",
            "listener_list_in_directory",
          );
        }
      });
      return true;
    }

    if (isGetTreeCommand(parsed)) {
      logFileCommand(
        `[Listen] Received get_tree command: path=${parsed.path}, depth=${parsed.depth}`,
      );
      runDetachedListenerTask("get_tree", async () => {
        try {
          const { entries: results, hasMoreDepth } = await getTreeDirect({
            root: parsed.path,
            depth: parsed.depth,
          });

          logFileCommand(
            `[Listen] Sending get_tree_response: ${results.length} entries, has_more_depth=${hasMoreDepth}`,
          );
          safeSocketSend(
            socket,
            {
              type: "get_tree_response",
              path: parsed.path,
              request_id: parsed.request_id,
              entries: results,
              has_more_depth: hasMoreDepth,
              success: true,
            },
            "listener_get_tree_send_failed",
            "listener_get_tree",
          );
        } catch (err) {
          trackListenerError(
            "listener_get_tree_failed",
            err,
            "listener_file_browser",
          );
          warnFileCommand(
            `[Listen] get_tree error: ${err instanceof Error ? err.message : "Unknown error"}`,
          );
          safeSocketSend(
            socket,
            {
              type: "get_tree_response",
              path: parsed.path,
              request_id: parsed.request_id,
              entries: [],
              has_more_depth: false,
              success: false,
              error: err instanceof Error ? err.message : "Failed to get tree",
            },
            "listener_get_tree_send_failed",
            "listener_get_tree",
          );
        }
      });
      return true;
    }

    if (isReadFileCommand(parsed)) {
      const encoding = parsed.encoding ?? "utf8";
      logFileCommand(
        `[Listen] Received read_file command: path=${parsed.path}, encoding=${encoding}, request_id=${parsed.request_id}`,
      );
      runDetachedListenerTask("read_file", async () => {
        const admitted = activeReads < 2;
        if (admitted) activeReads++;
        try {
          if (!admitted) throw new Error("File read capacity reached");
          const content = await readFileReply(parsed.path, encoding);
          logFileCommand(
            `[Listen] read_file success: ${parsed.path} (${content.length} bytes, ${encoding})`,
          );
          if (
            !safeSocketSend(
              socket,
              {
                type: "read_file_response",
                request_id: parsed.request_id,
                path: parsed.path,
                content,
                encoding,
                success: true,
              },
              "listener_read_file_send_failed",
              "listener_read_file",
            )
          )
            throw new Error("File reply exceeds the available wire budget");
        } catch (err) {
          trackListenerError(
            "listener_read_file_failed",
            err,
            "listener_file_read",
          );
          warnFileCommand(
            `[Listen] read_file error: ${err instanceof Error ? err.message : "Unknown error"}`,
          );
          safeSocketSend(
            socket,
            {
              type: "read_file_response",
              request_id: parsed.request_id,
              path: parsed.path,
              content: null,
              encoding,
              success: false,
              error: err instanceof Error ? err.message : "Failed to read file",
            },
            "listener_read_file_send_failed",
            "listener_read_file",
          );
        } finally {
          if (admitted) activeReads--;
        }
      });
      return true;
    }

    if (isWriteFileCommand(parsed)) {
      logFileCommand(
        `[Listen] Received write_file command: path=${parsed.path}, request_id=${parsed.request_id}`,
      );
      runDetachedListenerTask("write_file", async () => {
        try {
          if (parsed.encoding === "base64" || parsed.append || parsed.move_to) {
            if (parsed.encoding !== "base64") {
              throw new Error("write_file append/move_to require base64");
            }
            const written = await writeBase64File(parsed);
            logFileCommand(
              `[Listen] write_file success: ${written.path} (${written.bytesWritten} bytes, base64${parsed.append ? ", append" : ""})`,
            );
            safeSocketSend(
              socket,
              {
                type: "write_file_response",
                request_id: parsed.request_id,
                path: written.path,
                bytes_written: written.bytesWritten,
                success: true,
              },
              "listener_write_file_send_failed",
              "listener_write_file",
            );
            return;
          }
          await writeUtf8FileViaTools(parsed.path, parsed.content);

          logFileCommand(
            `[Listen] write_file success: ${parsed.path} (${parsed.content.length} bytes)`,
          );
          safeSocketSend(
            socket,
            {
              type: "write_file_response",
              request_id: parsed.request_id,
              path: parsed.path,
              success: true,
            },
            "listener_write_file_send_failed",
            "listener_write_file",
          );
        } catch (err) {
          warnFileCommand(
            `[Listen] write_file error: ${err instanceof Error ? err.message : "Unknown error"}`,
          );
          safeSocketSend(
            socket,
            {
              type: "write_file_response",
              request_id: parsed.request_id,
              path: parsed.path,
              success: false,
              error:
                err instanceof Error ? err.message : "Failed to write file",
            },
            "listener_write_file_send_failed",
            "listener_write_file",
          );
        }
      });
      return true;
    }

    if (isWatchFileCommand(parsed)) {
      runDetachedListenerTask("watch_file", async () => {
        try {
          assertPathAllowed(parsed.path);
          const existing = fileWatchers.get(parsed.path);
          if (existing) {
            existing.refCount++;
            return;
          }
          const { watch } = await import("node:fs");
          const { stat } = await import("node:fs/promises");
          if (cancelledWatches.delete(parsed.path)) return;
          const watcher = watch(
            parsed.path,
            { persistent: false },
            (eventType) => {
              if (eventType !== "change" && eventType !== "rename") return;
              const existing = watchDebounceTimers.get(parsed.path);
              if (existing) clearTimeout(existing);
              watchDebounceTimers.set(
                parsed.path,
                setTimeout(async () => {
                  watchDebounceTimers.delete(parsed.path);
                  try {
                    assertPathAllowed(parsed.path);
                    const stats = await stat(parsed.path);
                    assertPathAllowed(parsed.path);
                    safeSocketSend(
                      socket,
                      {
                        type: "file_changed",
                        path: parsed.path,
                        lastModified: Math.round(stats.mtimeMs),
                      },
                      "listener_file_changed_send_failed",
                      "listener_watch_file",
                    );
                  } catch {
                    watcher.close();
                    if (fileWatchers.get(parsed.path)?.watcher === watcher)
                      fileWatchers.delete(parsed.path);
                  }
                }, 150),
              );
            },
          );
          watcher.on("error", () => {
            watcher.close();
            fileWatchers.delete(parsed.path);
          });
          fileWatchers.set(parsed.path, { watcher, refCount: 1 });
        } catch {}
      });
      return true;
    }

    if (isUnwatchFileCommand(parsed)) {
      const entry = fileWatchers.get(parsed.path);
      if (entry) {
        entry.refCount--;
        if (entry.refCount <= 0) {
          entry.watcher.close();
          fileWatchers.delete(parsed.path);
        }
      } else if (!isPathBlocked(parsed.path)) {
        cancelledWatches.add(parsed.path);
      }
      const timer = watchDebounceTimers.get(parsed.path);
      if (timer) {
        clearTimeout(timer);
        watchDebounceTimers.delete(parsed.path);
      }
      return true;
    }

    if (isEditFileCommand(parsed)) {
      logFileCommand(
        `[Listen] Received edit_file command: file_path=${parsed.file_path}, request_id=${parsed.request_id}`,
      );
      runDetachedListenerTask("edit_file", async () => {
        try {
          assertToolFilePathAllowed(parsed.file_path);
          const { edit } = await import("@/tools/impl/edit");

          logFileCommand(
            `[Listen] Executing edit: old_string="${parsed.old_string.slice(0, 50)}${parsed.old_string.length > 50 ? "..." : ""}"`,
          );
          const result = await edit({
            file_path: parsed.file_path,
            old_string: parsed.old_string,
            new_string: parsed.new_string,
            replace_all: parsed.replace_all,
            expected_replacements: parsed.expected_replacements,
          });
          logFileCommand(
            `[Listen] edit_file success: ${result.replacements} replacement(s) at line ${result.startLine}`,
          );
          if (result.replacements > 0) {
            try {
              const contentAfter = await readFileReply(
                parsed.file_path,
                "utf8",
              );
              safeSocketSend(
                socket,
                {
                  type: "file_ops",
                  path: parsed.file_path,
                  cg_entries: [],
                  ops: [],
                  source: "agent",
                  document_content: contentAfter,
                },
                "listener_edit_file_ops_send_failed",
                "listener_edit_file",
              );
            } catch {}
          }

          safeSocketSend(
            socket,
            {
              type: "edit_file_response",
              request_id: parsed.request_id,
              file_path: parsed.file_path,
              message: result.message,
              replacements: result.replacements,
              start_line: result.startLine,
              success: true,
            },
            "listener_edit_file_send_failed",
            "listener_edit_file",
          );
        } catch (err) {
          trackListenerError(
            "listener_edit_file_failed",
            err,
            "listener_file_edit",
          );
          warnFileCommand(
            `[Listen] edit_file error: ${err instanceof Error ? err.message : "Unknown error"}`,
          );
          safeSocketSend(
            socket,
            {
              type: "edit_file_response",
              request_id: parsed.request_id,
              file_path: parsed.file_path,
              message: null,
              replacements: 0,
              success: false,
              error: err instanceof Error ? err.message : "Failed to edit file",
            },
            "listener_edit_file_send_failed",
            "listener_edit_file",
          );
        }
      });
      return true;
    }

    if (isFileOpsCommand(parsed)) {
      if (parsed.document_content !== undefined) {
        runDetachedListenerTask("file_ops", async () => {
          try {
            assertPathAllowed(parsed.path);
            const content = parsed.document_content as string;
            await writeUtf8Text(parsed.path, content);
            logFileCommand(
              `[Listen] file_ops: wrote ${content.length} bytes to ${parsed.path}`,
            );
          } catch (err) {
            warnFileCommand(
              `[Listen] file_ops error: ${err instanceof Error ? err.message : "Unknown error"}`,
            );
          }
        });
      }
      return true;
    }

    return false;
  };

  return { handle, dispose };
}
