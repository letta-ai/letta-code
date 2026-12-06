import { setTimeout as delay } from "node:timers/promises";
import { getRuntimeContext } from "@/runtime-context";
import { resolveForegroundYieldMs } from "@/tools/foreground-yield";
import { type BackgroundProcess, backgroundProcesses } from "./process_manager";

export type ScriptOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string };

type Cell = {
  scope: string;
  completed: Promise<ScriptOutcome>;
  takeLogs(): string;
};

export const codeModeCells = new WeakMap<BackgroundProcess, Cell>();
export const MAX_OUTPUT_CHARS = 30_000;

export function codeModeScope() {
  const runtime = getRuntimeContext();
  if (
    !runtime?.agentId &&
    (!runtime?.conversationId || runtime.conversationId === "default")
  )
    return undefined;
  return JSON.stringify([
    runtime.agentId,
    runtime.conversationId ?? "default",
    runtime.actingUserId ?? null,
  ]);
}

export function boundedOutput(value: string, limit = MAX_OUTPUT_CHARS) {
  const cap = Math.max(
    1,
    Math.min(MAX_OUTPUT_CHARS, Math.trunc(limit) || MAX_OUTPUT_CHARS),
  );
  return value.length <= cap ? value : `${value.slice(0, cap - 1)}…`;
}

export async function observeScript(
  completed: Promise<ScriptOutcome>,
  ms: number,
  signal?: AbortSignal,
) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      completed,
      delay(Math.min(60_000, Math.max(0, ms)), "yield" as const, {
        signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export async function codeModeWait(args: {
  task_id: string;
  yield_time_ms?: number;
  max_output_chars?: number;
  terminate?: boolean;
  signal?: AbortSignal;
}) {
  const task = backgroundProcesses.get(args.task_id);
  const cell = task && codeModeCells.get(task);
  if (!task || !cell || cell.scope !== codeModeScope()) {
    return {
      status: "error",
      content: "No such CodeMode task in this conversation.",
    };
  }
  if (args.terminate && task.status === "running") task.process.kill();
  const observed = await observeScript(
    cell.completed,
    args.yield_time_ms ?? resolveForegroundYieldMs(),
    args.signal,
  );
  if (observed === "yield") {
    return {
      status: "success",
      content: `CodeMode task ${args.task_id} is running.\n${boundedOutput(cell.takeLogs(), args.max_output_chars)}`,
    };
  }
  return {
    status: observed.ok ? "success" : "error",
    content: boundedOutput(
      observed.ok ? observed.text : observed.error,
      args.max_output_chars,
    ),
  };
}
