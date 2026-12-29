import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { filePolicyRules } from "@/permissions/org-file-policy";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";
import { electronRunAsNodeEnv } from "@/utils/letta-cli-launcher";
import { isRecord } from "@/utils/type-guards";
import {
  ASYNC_METHODS,
  type ScriptBindings,
  type ScriptInput,
  SYNC_METHODS,
} from "./script-runtime";

function createDispatcher(bindings: ScriptBindings) {
  const agents = new Map<
    number,
    ((...args: unknown[]) => unknown) & { conversationId?: string }
  >();
  return (method: string, args: unknown[], sync: boolean) => {
    const [first, ...rest] = args;
    if (sync) {
      if (
        method === "createAgent" &&
        typeof bindings.agent === "function" &&
        isRecord(first)
      ) {
        const id = agents.size;
        agents.set(id, bindings.agent(first));
        return id;
      }
      if (method === "conversationId" && typeof first === "number")
        return agents.get(first)?.conversationId;
      if (
        method === "budget" &&
        isRecord(bindings.budget) &&
        typeof first === "string" &&
        Object.hasOwn(bindings.budget, first)
      )
        return bindings.budget[first];
      if (method === "log" && typeof first === "string")
        return bindings.log(first);
      if (
        SYNC_METHODS.includes(method) &&
        typeof bindings[method] === "function"
      )
        return bindings[method](...args);
    } else {
      if (method === "turn" && typeof first === "number")
        return agents.get(first)?.(...rest);
      if (
        method === "tool" &&
        typeof first === "string" &&
        isRecord(bindings.tools)
      ) {
        const tool = bindings.tools[first];
        if (typeof tool === "function") return tool(...rest);
      }
      if (
        (method === "sh" ||
          method === "agent" ||
          ASYNC_METHODS.includes(method)) &&
        typeof bindings[method] === "function"
      )
        return bindings[method](...args);
    }
    throw new Error("Invalid script worker request.");
  };
}

export async function runScriptWorker(
  input: ScriptInput,
  bindings: ScriptBindings,
  signal: AbortSignal,
  budget: { getBudgetError(): Error | undefined; onBudgetObserved(): void },
): Promise<unknown> {
  const cwd = getCurrentWorkingDirectory();
  const worker = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./script-worker.ts"
        : "./script-worker.js",
      import.meta.url,
    ),
  );
  const { launcher, env, backend } = await applyShellSandbox(
    [
      process.execPath,
      ...(process.versions.bun ? ["--no-env-file"] : []),
      worker,
    ],
    cwd,
    process.env,
    { scriptWorker: true },
  );
  if (
    !backend ||
    (backend === "bwrap" && filePolicyRules().some((rule) => !rule.concrete))
  ) {
    throw new Error(
      "Script execution denied: the OS sandbox cannot enforce the active policy.",
    );
  }
  signal.throwIfAborted();
  const child = spawn(launcher[0] as string, launcher.slice(1), {
    cwd,
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      ...electronRunAsNodeEnv(process.execPath),
    },
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const requests = child.stdio[3] as Readable;
  const replies = child.stdio[4] as Writable;
  const dispatch = createDispatcher(bindings);
  const completion = Promise.withResolvers<unknown>();
  let stopped = false;
  const fail = (error: unknown) => {
    stopped = true;
    completion.reject(error);
  };
  const abort = () => fail(signal.reason);
  let missedHeartbeats = 0;
  const watchdog = setInterval(() => {
    if (++missedHeartbeats >= 6) fail(new Error("Script worker timed out."));
  }, 5_000);
  signal.addEventListener("abort", abort, { once: true });
  child.once("error", fail);
  child.stdin.on("error", fail);
  requests.on("error", fail);
  replies.on("error", fail);
  let stderr = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("error", fail);
    stream.setEncoding("utf8");
    stream.on("data", (text: string) => {
      if (stream === child.stderr) stderr = (stderr + text).slice(-2048);
      if (!stopped) bindings.log(text.trimEnd());
    });
  }
  child.once("close", (code, signal) =>
    fail(new Error(`Script worker exited (${signal ?? code}): ${stderr}`)),
  );

  async function handle(message: unknown) {
    if (stopped) return;
    if (!isRecord(message)) throw new Error("Invalid script worker request.");
    if (message.heartbeat === true) {
      missedHeartbeats = 0;
      watchdog.refresh();
      return;
    }
    if (message.done === true) {
      stopped = true;
      if (isRecord(message.error)) {
        const error = budget.getBudgetError();
        fail(
          error && message.error.code === "budget_exceeded"
            ? error
            : new Error(String(message.error.message)),
        );
      } else {
        if (message.observed === true) budget.onBudgetObserved();
        completion.resolve(message.result);
      }
      return;
    }
    const { method, id, args } = message;
    if (
      typeof method !== "string" ||
      !Array.isArray(args) ||
      (id !== undefined && !Number.isSafeInteger(id))
    )
      throw new Error("Invalid script worker request.");
    const output = id === undefined ? replies : child.stdin;
    let data: string;
    try {
      const value = await dispatch(method, args, id === undefined);
      data = JSON.stringify({ id, value });
    } catch (error) {
      data = JSON.stringify({
        id,
        error: {
          message: error instanceof Error ? error.message : String(error),
          ...(isRecord(error)
            ? {
                code: error.code,
                conversationId: error.conversationId,
                callIndex: error.callIndex,
              }
            : {}),
        },
      });
    }
    if (!stopped) output.write(`${data}\n`);
  }

  let buffer = "";
  requests.setEncoding("utf8");
  requests.on("data", (data: string) => {
    if (stopped) return;
    buffer += data;
    while (!stopped) {
      const index = buffer.indexOf("\n");
      if ((index < 0 ? buffer.length : index) > 16 * 1024 * 1024) {
        fail(new Error("Script worker message too large."));
        return;
      }
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        void handle(JSON.parse(line)).catch(fail);
      } catch (error) {
        fail(error);
      }
    }
  });
  try {
    child.stdin.write(
      `${JSON.stringify({ ...input, methods: Object.keys(bindings) })}\n`,
    );
    return await completion.promise;
  } finally {
    stopped = true;
    clearInterval(watchdog);
    signal.removeEventListener("abort", abort);
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
}
