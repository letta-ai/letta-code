import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { GroupedMap } from "@/utils/grouped-map";

type TimerHandle = ReturnType<typeof setTimeout>;

export interface BackgroundProcessHandle {
  kill(signal?: string | number): unknown;
}

export interface BackgroundRuntimeScope {
  agentId: string;
  conversationId: string;
}

export interface BackgroundProcess {
  persistState?: () => Promise<void>;
  process: BackgroundProcessHandle;
  completion?: Promise<unknown>;
  terminate?: () => void;
  foregroundBash?: boolean;
  command: string;
  stdout?: string[];
  stderr?: string[];
  status: "running" | "completed" | "failed";
  exitCode: number | null;
  startTime?: Date;
  outputFile?: string;
  totalStdoutLines?: number;
  totalStderrLines?: number;
  cleanupTimer?: TimerHandle;
  runtimeScope?: BackgroundRuntimeScope;
  actingUserId?: string | null;
  kind?: "monitor" | "workflow" | "tool";
  remote?: boolean;
  cancel?: () => Promise<{ killed: boolean; output: string }>;
  description?: string;
  monitorEndStatus?: "expired" | "stopped" | "paused";
  monitorSource?: "command" | "websocket" | "script" | "github_pull_request";
  persistent?: boolean;
  secrets?: Readonly<Record<string, string>>;
  completionNotificationSuppressed?: boolean;
}

export interface BackgroundTask {
  description: string;
  subagentType: string;
  displayType?: string;
  subagentId: string;
  status: "running" | "completed" | "failed" | "timed_out";
  error?: string;
  startTime: Date;
  outputFile: string;
  abortController?: AbortController;
  completion?: Promise<void>;
  stop?: () => Promise<void>;
  cancelPendingWakes?: () => Promise<void>;
  remote?: boolean;
  remoteFollower?: boolean;
  cleanupTimer?: TimerHandle;
  runtimeScope?: BackgroundRuntimeScope;
  actingUserId?: string | null;
  lifecycle?: SubagentLifecycle;
}

export function backgroundScopeKey(
  agentId: string | null,
  conversationId: string,
): string {
  return JSON.stringify([agentId, conversationId]);
}

function processGroups(entry: {
  runtimeScope?: BackgroundRuntimeScope;
}): string[] {
  const scope = entry.runtimeScope;
  return scope
    ? [
        backgroundScopeKey(scope.agentId, scope.conversationId),
        backgroundScopeKey(null, scope.conversationId),
      ]
    : [];
}

export const backgroundProcesses = new GroupedMap<string, BackgroundProcess>(
  processGroups,
);
export const backgroundTasks = new GroupedMap<string, BackgroundTask>(
  processGroups,
);

type BackgroundProcessStateListener = (scope?: BackgroundRuntimeScope) => void;

const backgroundProcessStateListeners =
  new Set<BackgroundProcessStateListener>();

export function subscribeToBackgroundProcessState(
  listener: BackgroundProcessStateListener,
): () => void {
  backgroundProcessStateListeners.add(listener);
  return () => backgroundProcessStateListeners.delete(listener);
}

export function notifyBackgroundProcessStateChanged(
  scope?: BackgroundRuntimeScope,
): void {
  for (const key of scope
    ? processGroups({ runtimeScope: scope })
    : [undefined]) {
    backgroundProcesses.touch(key);
    backgroundTasks.touch(key);
  }
  for (const listener of backgroundProcessStateListeners) {
    listener(scope);
  }
}

let backgroundOutputDir: string | undefined;
let bashIdCounter = 1;
export function getNextBashId() {
  return `bash_${bashIdCounter++}`;
}

export function getNextMonitorId() {
  return `monitor_${crypto.randomUUID()}`;
}

let workflowIdCounter = 1;
export function getNextWorkflowId() {
  return `workflow_${workflowIdCounter++}`;
}

let codeModeIdCounter = 1;
export function getNextCodeModeId() {
  return `code_mode_${codeModeIdCounter++}`;
}

let replCellIdCounter = 1;
export function getNextReplCellId() {
  return `repl_cell_${replCellIdCounter++}`;
}

let execSessionIdCounter = 1;
export function getNextExecSessionId() {
  return String(execSessionIdCounter++);
}

let taskIdCounter = 1;
export function getNextTaskId() {
  return `task_${taskIdCounter++}`;
}

let downloadIdCounter = 1;
export function getNextDownloadId() {
  return `download_${downloadIdCounter++}`;
}

interface BackgroundRetentionConfig {
  completedEntryTtlMs: number;
  maxProcessLinesPerStream: number;
  maxProcessCharsPerStream: number;
  maxRunningProcesses: number;
  maxRunningTasks: number;
}

const DEFAULT_BACKGROUND_RETENTION_CONFIG: BackgroundRetentionConfig = {
  completedEntryTtlMs: 5 * 60 * 1000,
  maxProcessLinesPerStream: 500,
  maxProcessCharsPerStream: 30_000,
  maxRunningProcesses: 32,
  maxRunningTasks: 32,
};

let backgroundRetentionConfig: BackgroundRetentionConfig = {
  ...DEFAULT_BACKGROUND_RETENTION_CONFIG,
};

function clearCleanupTimer(entry: { cleanupTimer?: TimerHandle }): void {
  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = undefined;
  }
}

export function unrefTimer(timer: TimerHandle): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

function scheduleCompletedEntryCleanup<
  T extends {
    status: string;
    cleanupTimer?: TimerHandle;
  },
>(entries: Map<string, T>, id: string): void {
  const entry = entries.get(id);
  if (!entry || entry.status === "running") {
    return;
  }

  clearCleanupTimer(entry);
  const timer = setTimeout(() => {
    const current = entries.get(id);
    if (!current || current !== entry || current.status === "running") {
      return;
    }
    clearCleanupTimer(current);
    entries.delete(id);
  }, backgroundRetentionConfig.completedEntryTtlMs);
  unrefTimer(timer);
  entry.cleanupTimer = timer;
}

function trimBufferedLines(lines: string[]): string[] {
  const maxLines = backgroundRetentionConfig.maxProcessLinesPerStream;
  const maxChars = backgroundRetentionConfig.maxProcessCharsPerStream;

  const retained =
    lines.length > maxLines ? lines.slice(-maxLines) : lines.slice();
  let charCount = retained.reduce((sum, line) => sum + line.length + 1, 0);

  while (retained.length > 1 && charCount > maxChars) {
    const removed = retained.shift();
    charCount -= (removed?.length ?? 0) + 1;
  }

  if (retained.length === 1 && charCount > maxChars) {
    const [line] = retained;
    if (line !== undefined) {
      retained[0] = line.slice(-maxChars);
    }
  }

  return retained;
}

export function __setBackgroundRetentionConfigForTests(
  overrides: Partial<BackgroundRetentionConfig>,
): void {
  backgroundRetentionConfig = {
    ...backgroundRetentionConfig,
    ...overrides,
  };
}

export function __resetBackgroundRetentionConfigForTests(): void {
  backgroundRetentionConfig = {
    ...DEFAULT_BACKGROUND_RETENTION_CONFIG,
  };
}

export function clearBackgroundProcessCleanup(id: string): void {
  const entry = backgroundProcesses.get(id);
  if (entry) {
    clearCleanupTimer(entry);
  }
}

export function clearBackgroundTaskCleanup(id: string): void {
  const entry = backgroundTasks.get(id);
  if (entry) {
    clearCleanupTimer(entry);
  }
}

function countRunningEntries<T extends { status: string }>(
  entries: Map<string, T>,
): number {
  let count = 0;
  for (const entry of entries.values()) {
    if (entry.status === "running") {
      count += 1;
    }
  }
  return count;
}

export function assertBackgroundProcessCapacity(): void {
  const runningCount = countRunningEntries(backgroundProcesses);
  if (runningCount >= backgroundRetentionConfig.maxRunningProcesses) {
    throw new Error(
      `Too many background processes already running (${runningCount}/${backgroundRetentionConfig.maxRunningProcesses}). Stop one before starting another.`,
    );
  }
}

let pendingRemoteTasks = 0;

export function reserveRemoteBackgroundTask(): () => void {
  assertBackgroundTaskCapacity(true);
  pendingRemoteTasks++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingRemoteTasks--;
  };
}

export function assertBackgroundTaskCapacity(remote = false): void {
  const limit = remote
    ? Number(process.env.LETTA_MAX_REMOTE_RUNNING_TASKS)
    : backgroundRetentionConfig.maxRunningTasks;
  if (remote && (!Number.isSafeInteger(limit) || limit <= 0)) return;

  let runningCount = remote ? pendingRemoteTasks : 0;
  for (const task of backgroundTasks.values()) {
    if (task.status === "running" && (task.remote === true) === remote) {
      runningCount++;
    }
  }
  if (runningCount >= limit) {
    throw new Error(
      `Too many background tasks already running (${runningCount}/${limit}). Wait for one to finish before starting another.`,
    );
  }
}

export function scheduleBackgroundProcessCleanup(id: string): void {
  scheduleCompletedEntryCleanup(backgroundProcesses, id);
}

export function scheduleBackgroundTaskCleanup(id: string): void {
  const task = backgroundTasks.get(id);
  if (task) notifyBackgroundProcessStateChanged(task.runtimeScope);
  scheduleCompletedEntryCleanup(backgroundTasks, id);
}

export function appendBackgroundProcessOutput(
  processState: BackgroundProcess,
  stream: "stdout" | "stderr",
  text: string,
): void {
  const lines = text.split("\n").filter(Boolean);
  if (lines.length === 0) {
    return;
  }

  if (stream === "stdout") {
    processState.totalStdoutLines =
      (processState.totalStdoutLines ?? processState.stdout?.length ?? 0) +
      lines.length;
    processState.stdout = trimBufferedLines([
      ...(processState.stdout ?? []),
      ...lines,
    ]);
    return;
  }

  processState.totalStderrLines =
    (processState.totalStderrLines ?? processState.stderr?.length ?? 0) +
    lines.length;
  processState.stderr = trimBufferedLines([
    ...(processState.stderr ?? []),
    ...lines,
  ]);
}

export function isActiveBackgroundOutputDir(path: string): boolean {
  const scratchpad = process.env.LETTA_SCRATCHPAD;
  if (
    path === backgroundOutputDir ||
    (scratchpad && path === resolve(scratchpad))
  ) {
    return true;
  }
  const owner = /^letta-background-(\d+)-/.exec(basename(path));
  if (!owner) return false;
  const pid = Number(owner[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function getBackgroundOutputDir(): string {
  const scratchpad = process.env.LETTA_SCRATCHPAD;
  if (scratchpad) {
    return scratchpad;
  }

  if (!backgroundOutputDir) {
    backgroundOutputDir = mkdtempSync(
      join(tmpdir(), `letta-background-${process.pid}-`),
    );
    chmodSync(backgroundOutputDir, 0o700);
  }

  return backgroundOutputDir;
}

export function __resetBackgroundOutputDirForTests(): void {
  backgroundOutputDir = undefined;
}

function ensureBackgroundOutputDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (!process.env.LETTA_SCRATCHPAD) {
    chmodSync(dir, 0o700);
  }
}

export function createBackgroundOutputFile(id: string): string {
  const dir = getBackgroundOutputDir();

  ensureBackgroundOutputDir(dir);

  const filePath = join(dir, `${id}.log`);
  writeFileSync(filePath, "", { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

export function appendToOutputFile(filePath: string, content: string): boolean {
  try {
    appendFileSync(filePath, content);
    return true;
  } catch {
    return false;
  }
}

export function scrubCompletedBackgroundOutput(
  processState: BackgroundProcess,
): boolean {
  if (!processState.outputFile) return true;
  try {
    const content = readFileSync(processState.outputFile, "utf8");
    writeFileSync(
      processState.outputFile,
      scrubSecretsFromString(content, processState.secrets ?? {}),
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}
