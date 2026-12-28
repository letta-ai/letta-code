import { readSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  ASYNC_METHODS,
  observeCall,
  runScript,
  type ScriptInput,
  SYNC_METHODS,
  scriptTools,
} from "./script-runtime";

function send(message: unknown) {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(3, bytes, offset);
}

interface Reply {
  id: number;
  value?: unknown;
  error?: {
    message: string;
    code?: string;
    conversationId?: string;
    callIndex?: number;
  };
}

function unwrap(reply: Reply) {
  if (reply.error)
    throw Object.assign(new Error(reply.error.message), reply.error);
  return reply.value;
}

function sync(method: string, ...args: unknown[]) {
  send({ method, args });
  const chunks: Buffer[] = [];
  while (true) {
    const buffer = Buffer.allocUnsafe(8192);
    const n = readSync(4, buffer);
    if (!n) throw new Error("Script host disconnected.");
    chunks.push(buffer.subarray(0, n));
    if (buffer[n - 1] === 10)
      return unwrap(JSON.parse(Buffer.concat(chunks).toString()));
  }
}

const pending = new Map<number, PromiseWithResolvers<unknown>>();
let nextId = 0;
let observed = false;

async function start(input: ScriptInput & { methods: string[] }) {
  function call(method: string, ...args: unknown[]) {
    const id = ++nextId;
    const request = Promise.withResolvers<unknown>();
    try {
      send({ method, args, id });
      pending.set(id, request);
    } catch (error) {
      request.reject(error);
    }
    const promise = request.promise;
    if (
      input.workflow &&
      ["agent", "turn", "decide", "tool", "sh"].includes(method)
    ) {
      return observeCall(promise, (error) => {
        if ((error as { code?: string })?.code === "budget_exceeded")
          observed = true;
      });
    }
    void promise.catch(() => {});
    return promise;
  }

  const tools = scriptTools(new Set(input.builtinToolNames), (name, args) =>
    args === undefined ? call("tool", name) : call("tool", name, args),
  );
  function agent(prompt: unknown, ...options: unknown[]) {
    if (
      !prompt ||
      typeof prompt !== "object" ||
      Array.isArray(prompt) ||
      options[0] !== undefined
    )
      return call("agent", prompt, ...options);
    const id = sync("createAgent", prompt);
    const turn = (...args: unknown[]) => call("turn", id, ...args);
    return Object.defineProperty(turn, "conversationId", {
      get: () => sync("conversationId", id),
    });
  }
  function sh(command: string | TemplateStringsArray, ...values: unknown[]) {
    return call(
      "sh",
      typeof command === "string" ? command : String.raw(command, ...values),
    );
  }
  const budget = Object.freeze({
    get spent() {
      return sync("budget", "spent");
    },
    get limit() {
      return sync("budget", "limit");
    },
    get remaining() {
      return sync("budget", "remaining");
    },
  });
  const bindings: Record<string, unknown> = {};
  for (const method of input.methods) {
    if (SYNC_METHODS.includes(method))
      bindings[method] = (...args: unknown[]) => sync(method, ...args);
    if (ASYNC_METHODS.includes(method))
      bindings[method] = (...args: unknown[]) => call(method, ...args);
  }
  const result = await runScript(input, {
    ...bindings,
    tools,
    ...(input.methods.includes("sh") ? { sh } : {}),
    ...(input.workflow ? { agent, budget } : {}),
    log: (message) => sync("log", message),
  });
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.end(() => resolve())),
    ),
  );
  send({ done: true, result, observed });
}

setInterval(() => send({ heartbeat: true }), 5000).unref();
const lines = createInterface({ input: process.stdin });
let started = false;
lines.on("line", (line) => {
  if (!started) {
    started = true;
    void start(JSON.parse(line)).catch((error) =>
      send({
        done: true,
        error: {
          message: String(error?.message ?? error),
          code: error?.code,
        },
      }),
    );
    return;
  }
  const reply: Reply = JSON.parse(line);
  const request = pending.get(reply.id);
  if (!request) return;
  pending.delete(reply.id);
  try {
    request.resolve(unwrap(reply));
  } catch (error) {
    request.reject(error);
  }
});
lines.on("close", () => process.exit());
