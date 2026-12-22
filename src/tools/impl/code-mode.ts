import { rmSync } from "node:fs";
import { INTERRUPTED_BY_USER } from "@/constants";
import { getRuntimeContext } from "@/runtime-context";
import { resolveForegroundYieldMs } from "@/tools/foreground-yield";
import {
  createScriptToolScope,
  resolveScriptParentAgentId,
} from "@/tools/script-tool-scope";
import {
  captureSecretRedactions,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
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
  boundedOutput,
  codeModeCells,
  codeModeScope,
  MAX_OUTPUT_CHARS,
  observeScript,
  type ScriptOutcome,
} from "./code-mode-wait";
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
  yield_time_ms?: number;
  max_output_chars?: number;
  run_in_background?: boolean;
  signal?: AbortSignal;
  parentScope?: { agentId: string; conversationId: string };
  foregroundYieldMs?: number;
}

const MAX_SESSIONS = 64;
const sessions = new Map<string, ReturnType<typeof createSession>>();

function createSession() {
  const values = new Map<string, string>();
  return {
    store(key: string, value: unknown) {
      const json = JSON.stringify(value);
      if (
        typeof key !== "string" ||
        json === undefined ||
        json.length + key.length > 65536 ||
        (!values.has(key) && values.size >= 64)
      ) {
        throw new Error(
          "store requires a string key and JSON data within the session limit (64 entries, 64 KiB each).",
        );
      }
      values.set(key, json);
    },
    load(key: string) {
      const json = values.get(key);
      return json === undefined ? undefined : JSON.parse(json);
    },
  };
}

function sessionFor(key?: string) {
  if (!key) return createSession();
  const session = sessions.get(key) ?? createSession();
  sessions.delete(key);
  sessions.set(key, session);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (!oldest.done) sessions.delete(oldest.value);
  }
  return session;
}

export async function code_mode(
  input: string,
): Promise<{ content: string; status: string }>;
export async function code_mode(
  input: CodeModeArgs,
): Promise<{ content: string; status: string }>;
export async function code_mode(input: CodeModeArgs | string) {
  const args = typeof input === "string" ? { code: input } : input;
  const {
    run_in_background = false,
    signal,
    foregroundYieldMs = args.yield_time_ms ?? resolveForegroundYieldMs(),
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
  const approvals = new Set<Promise<unknown>>();
  const requestApproval = getRuntimeContext()?.requestScriptApproval;
  let scope: Awaited<ReturnType<typeof createScriptToolScope>>;
  try {
    assertBackgroundProcessCapacity(args.parentScope);
    scope = await createScriptToolScope(
      await resolveScriptParentAgentId(args),
      controller.signal,
      {
        parentScope: args.parentScope,
        disableAutoBackground: true,
        requestApproval:
          requestApproval &&
          (async (request) => {
            const pending = requestApproval(request);
            approvals.add(pending);
            try {
              return await pending;
            } finally {
              approvals.delete(pending);
            }
          }),
      },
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
    kind: "tool",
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

  const scopeKey = codeModeScope();
  const redactions = captureSecretRedactions(
    getRuntimeContext()?.agentId ?? undefined,
  );
  const scrub = (value: string) => scrubSecretsFromString(value, redactions);
  const output: string[] = [];
  let outputSize = 0;
  let logs = "";
  const settled: Promise<ScriptOutcome> = executeToolScript({
    ...scope,
    script: args.code,
    globals: sessionFor(scopeKey),
    args: args.args,
    signal: controller.signal,
    onProgress: (event) => {
      if (event.kind !== "log") return;
      const message = scrub(event.message);
      if (outputSize < MAX_OUTPUT_CHARS) {
        const part = boundedOutput(message, MAX_OUTPUT_CHARS - outputSize);
        output.push(part);
        outputSize += part.length + 1;
      }
      logs = `${logs}${message.slice(-MAX_OUTPUT_CHARS)}\n`.slice(
        -MAX_OUTPUT_CHARS,
      );
      appendToOutputFile(outputFile, `${message}\n`);
    },
  })
    .finally(retainToolContext(getRuntimeContext()?.toolContextId))
    .then((result): ScriptOutcome => {
      try {
        return { ok: true, text: scrub(JSON.stringify({ result, output })) };
      } catch (error) {
        return {
          ok: false,
          error: `Script result is not JSON-serializable: ${String(error)}`,
        };
      }
    })
    .catch(
      (error: unknown): ScriptOutcome => ({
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
          : `\n[error] ${scrub(outcome.error)}\n`,
      );
      return outcome.ok
        ? { ok: true as const, text: boundedOutput(outcome.text) }
        : { ok: false as const, error: boundedOutput(scrub(outcome.error)) };
    })
    .finally(() => scope.cleanup());

  processState.completion = settled;
  const notifyWhenSettled = () => {
    if (scopeKey)
      codeModeCells.set(processState, {
        scope: scopeKey,
        completed: settled,
        takeLogs() {
          const chunk = logs;
          logs = "";
          return chunk;
        },
      });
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
          result: boundedOutput(
            outcome.ok ? outcome.text : `CodeMode failed: ${outcome.error}`,
            args.max_output_chars,
          ),
          outputFile,
          usage: { durationMs },
        }),
        ...notificationScope,
      });
    });
  };

  if (!run_in_background) {
    let first =
      isQueueBridgeConnected() || args.yield_time_ms !== undefined
        ? await observeScript(settled, foregroundYieldMs)
        : await settled;
    while (first === "yield" && approvals.size) {
      await Promise.allSettled([...approvals]);
      first = await observeScript(settled, foregroundYieldMs);
    }
    signal?.removeEventListener("abort", forwardAbort);
    if (first !== "yield") {
      backgroundProcesses.delete(taskId);
      rmSync(outputFile, { force: true });
      if (first.ok)
        return {
          content: boundedOutput(first.text, args.max_output_chars),
          status: "success",
        };
      return {
        content: signal?.aborted
          ? INTERRUPTED_BY_USER
          : boundedOutput(first.error, args.max_output_chars),
        status: "error",
      };
    }
    notifyWhenSettled();
    return {
      content: `CodeMode script is still running with task ID: ${taskId}\nOutput file: ${outputFile}\nUse CodeModeWait to collect output or terminate the task.`,
      status: "success",
    };
  }

  notifyWhenSettled();
  return {
    content: `CodeMode script running in background with ID: ${taskId}\nOutput file: ${outputFile}`,
    status: "success",
  };
}
