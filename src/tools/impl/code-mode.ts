import { rmSync } from "node:fs";
import { getConversationId } from "@/agent/context";
import { INTERRUPTED_BY_USER } from "@/constants";
import { getRuntimeContext } from "@/runtime-context";
import { resolveForegroundYieldMs } from "@/tools/foreground-yield";
import {
  createScriptToolScope,
  resolveScriptParentAgentId,
} from "@/tools/script-tool-scope";
import { retainToolContext } from "@/tools/tool-context-retention";
import { formatWorkflowDuration } from "@/tools/workflow/format-stats";
import { executeToolScript } from "@/tools/workflow/workflow-engine";
import {
  addToMessageQueue,
  isQueueBridgeConnected,
} from "@/utils/message-queue-bridge";
import {
  formatTaskNotification,
  resolveNotificationScope,
} from "@/utils/task-notifications";
import {
  appendToOutputFile,
  assertBackgroundProcessCapacity,
  type BackgroundProcess,
  backgroundProcesses,
  createBackgroundOutputFile,
  getNextCodeModeId,
  notifyBackgroundProcessStateChanged,
  scheduleBackgroundProcessCleanup,
} from "./process_manager.js";

interface CodeModeArgs {
  code: string;
  args?: unknown;
  run_in_background?: boolean;
  signal?: AbortSignal;
  parentScope?: { agentId: string; conversationId: string };
  foregroundYieldMs?: number;
}

const MAX_NOTIFICATION_RESULT_CHARS = 30_000;

const MAX_SESSIONS = 64;
const sessions = new Map<string, ReturnType<typeof createSession>>();

function createSession() {
  const values = new Map<string, unknown>();
  return {
    state: Object.create(null) as Record<string, unknown>,
    store(key: string, value: unknown) {
      values.set(key, value);
    },
    load(key: string) {
      return values.get(key);
    },
  };
}

function sessionFor(args: CodeModeArgs) {
  const conversationId =
    args.parentScope?.conversationId ?? getConversationId();
  if (!conversationId || conversationId === "default") return createSession();
  const key = JSON.stringify([
    args.parentScope?.agentId ?? getRuntimeContext()?.agentId ?? null,
    conversationId,
  ]);
  const session = sessions.get(key) ?? createSession();
  sessions.delete(key);
  sessions.set(key, session);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (!oldest.done) sessions.delete(oldest.value);
  }
  return session;
}

type Outcome = { ok: true; text: string } | { ok: false; error: string };

function truncateResult(text: string): string {
  if (text.length <= MAX_NOTIFICATION_RESULT_CHARS) return text;
  const notice =
    "\n\n[CodeMode result truncated. Read the task output file for the full value.]";
  return `${text.slice(0, MAX_NOTIFICATION_RESULT_CHARS - notice.length)}${notice}`;
}

export async function code_mode(args: CodeModeArgs) {
  const {
    run_in_background = false,
    signal,
    foregroundYieldMs = resolveForegroundYieldMs(),
  } = args;
  if (typeof args.code !== "string" || !args.code.trim()) {
    return {
      content: "Provide a non-empty JavaScript function body in code.",
      status: "error",
    };
  }
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (!run_in_background) {
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
  }
  let scope: Awaited<ReturnType<typeof createScriptToolScope>>;
  try {
    assertBackgroundProcessCapacity(args.parentScope);
    scope = await createScriptToolScope(
      await resolveScriptParentAgentId(args),
      controller.signal,
      { disableAutoBackground: true },
    );
  } catch (error) {
    signal?.removeEventListener("abort", forwardAbort);
    return {
      content: controller.signal.aborted
        ? INTERRUPTED_BY_USER
        : error instanceof Error
          ? error.message
          : String(error),
      status: "error",
    };
  }

  const taskId = getNextCodeModeId();
  const outputFile = createBackgroundOutputFile(taskId);
  const firstLine = args.code.trim().split("\n")[0] ?? "";
  const processState: BackgroundProcess = {
    process: {
      kill() {
        controller.abort(new Error("CodeMode stopped via TaskStop"));
      },
    },
    command: `CodeMode: ${firstLine.slice(0, 80)}`,
    status: "running",
    exitCode: null,
    startTime: new Date(),
    outputFile,
    runtimeScope: args.parentScope,
  };
  backgroundProcesses.set(taskId, processState);
  const notificationScope = resolveNotificationScope(args.parentScope);

  const output: string[] = [];
  const settled: Promise<Outcome> = executeToolScript({
    ...scope,
    script: args.code,
    globals: sessionFor(args),
    args: args.args,
    signal: controller.signal,
    onProgress: (event) => {
      if (event.kind !== "log") return;
      output.push(event.message);
      appendToOutputFile(outputFile, `${event.message}\n`);
    },
  })
    .finally(retainToolContext(getRuntimeContext()?.toolContextId))
    .then((result): Outcome => {
      try {
        return { ok: true, text: JSON.stringify({ result, output }) };
      } catch (error) {
        return {
          ok: false,
          error: `Script result is not JSON-serializable: ${String(error)}`,
        };
      }
    })
    .catch(
      (error: unknown): Outcome => ({
        ok: false,
        error: controller.signal.aborted
          ? "CodeMode script stopped."
          : error instanceof Error
            ? error.message
            : String(error),
      }),
    )
    .then((outcome) => {
      processState.status = outcome.ok ? "completed" : "failed";
      processState.exitCode = outcome.ok ? 0 : 1;
      appendToOutputFile(
        outputFile,
        outcome.ok
          ? `\n[result]\n${outcome.text}\n`
          : `\n[error] ${outcome.error}\n`,
      );
      return outcome;
    })
    .finally(() => scope.cleanup());

  const notifyWhenSettled = () => {
    notifyBackgroundProcessStateChanged(notificationScope);
    void settled.then((outcome) => {
      notifyBackgroundProcessStateChanged(notificationScope);
      scheduleBackgroundProcessCleanup(taskId);
      if (processState.completionNotificationSuppressed) return;
      const status = outcome.ok ? "completed" : "failed";
      const durationMs = Date.now() - (processState.startTime?.getTime() ?? 0);
      addToMessageQueue({
        kind: "task_notification",
        text: formatTaskNotification({
          taskId,
          status,
          summary: `CodeMode script ${status} after ${formatWorkflowDuration(durationMs)}`,
          result: truncateResult(
            outcome.ok ? outcome.text : `CodeMode failed: ${outcome.error}`,
          ),
          outputFile,
          usage: { durationMs },
        }),
        ...notificationScope,
      });
    });
  };

  if (!run_in_background) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = isQueueBridgeConnected()
      ? await Promise.race([
          settled,
          new Promise<"yield">((resolve) => {
            timer = setTimeout(() => resolve("yield"), foregroundYieldMs);
          }),
        ])
      : await settled;
    clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
    if (first !== "yield") {
      backgroundProcesses.delete(taskId);
      rmSync(outputFile, { force: true });
      if (first.ok) return { content: first.text, status: "success" };
      return {
        content: signal?.aborted ? INTERRUPTED_BY_USER : first.error,
        status: "error",
      };
    }
    notifyWhenSettled();
    return {
      content: `CodeMode script is still running with task ID: ${taskId}\nOutput file: ${outputFile}\nYou will be notified when it completes. Do not poll unless you need intermediate output.`,
      status: "success",
    };
  }

  notifyWhenSettled();
  return {
    content: `CodeMode script running in background with ID: ${taskId}\nOutput file: ${outputFile}`,
    status: "success",
  };
}
