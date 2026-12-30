import { format } from "node:util";
import vm from "node:vm";

const MAX_ITEMS_PER_HELPER = 4096;

export interface ScriptInput {
  script: string;
  filename: string;
  workflow: boolean;
  args?: unknown;
  env?: Readonly<Record<string, string>>;
  builtinToolNames: string[];
}

export const SYNC_METHODS = ["store", "load", "emit", "phase"];
export const ASYNC_METHODS = ["listTools", "describeTool", "sleep", "decide"];

export type ScriptBindings = Record<string, unknown> & {
  log(message: string): void;
};

export function scriptTools(
  names: Set<string>,
  call: (name: string, args?: unknown) => Promise<unknown>,
) {
  return new Proxy(Object.freeze({}), {
    get: (_target, name) =>
      typeof name === "string" && (names.has(name) || name.startsWith("mcp__"))
        ? (args?: unknown) => call(name, args)
        : undefined,
  });
}

export function observeCall<T>(
  pending: Promise<T>,
  onRejected: (error: unknown) => void,
): Promise<T> {
  class WorkflowCall<T> extends Promise<T> {
    // biome-ignore lint/suspicious/noThenProperty: Only script rejection handlers count as observing a budget stop.
    override then<R = T, E = never>(
      fulfilled?: ((value: T) => R | PromiseLike<R>) | null,
      rejected?: ((reason: unknown) => E | PromiseLike<E>) | null,
    ): Promise<R | E> {
      if (typeof rejected !== "function") return super.then(fulfilled);
      return super.then(fulfilled, (error) => {
        onRejected(error);
        return rejected(error);
      });
    }
  }

  const call = new WorkflowCall<T>((resolve, reject) => {
    void pending.then(resolve, reject);
  });
  void Promise.prototype.then.call(call, undefined, () => {});
  return call;
}

async function collectResults(tasks: Promise<unknown>[]): Promise<unknown[]> {
  const outcomes = await Promise.allSettled(tasks);
  return outcomes.map((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}

async function parallel(thunks: unknown): Promise<unknown[]> {
  if (!Array.isArray(thunks)) {
    throw new Error("parallel() takes an array of zero-arg functions.");
  }
  if (thunks.length > MAX_ITEMS_PER_HELPER) {
    throw new Error(
      `parallel() accepts at most ${MAX_ITEMS_PER_HELPER} items, got ${thunks.length}.`,
    );
  }
  return collectResults(
    thunks.map(async (thunk) => {
      if (typeof thunk !== "function") {
        throw new Error("parallel() takes an array of zero-arg functions.");
      }
      return await thunk();
    }),
  );
}

async function pipeline(
  items: unknown,
  ...stages: unknown[]
): Promise<unknown[]> {
  if (!Array.isArray(items)) {
    throw new Error(
      "pipeline() takes an array of items followed by stage functions.",
    );
  }
  if (items.length > MAX_ITEMS_PER_HELPER) {
    throw new Error(
      `pipeline() accepts at most ${MAX_ITEMS_PER_HELPER} items, got ${items.length}.`,
    );
  }
  const stageFns = stages.map((stage, index) => {
    if (typeof stage !== "function") {
      const hint = Array.isArray(stage)
        ? " Pass stages separately as pipeline(items, stage1, stage2)."
        : "";
      throw new TypeError(
        `pipeline() stage ${index + 1} must be a function.${hint}`,
      );
    }
    return stage;
  });
  return collectResults(
    items.map(async (item, index) => {
      let value: unknown = item;
      for (const stage of stageFns) {
        value = await stage(value, item, index);
      }
      return value;
    }),
  );
}

export function runScript(
  input: ScriptInput,
  { log: emit, ...bindings }: ScriptBindings,
): Promise<unknown> {
  const log = (...messages: unknown[]) => emit(format(...messages));
  const context = vm.createContext({
    ...bindings,
    ...(input.workflow ? { parallel, pipeline, log } : {}),
    args: input.args,
    console: { log, warn: log, error: log, info: log },
    process: Object.freeze({ env: Object.freeze({ ...input.env }) }),
  });
  const wrapped = `(async () => { "use strict";\n${input.script}\n})()`;
  try {
    return new vm.Script(wrapped, { filename: input.filename }).runInContext(
      context,
    );
  } catch (error) {
    throw new Error(
      `${input.workflow ? "Workflow" : "CodeMode"} script failed to parse (scripts are plain JavaScript, not TypeScript): ${String(error)}`,
    );
  }
}
