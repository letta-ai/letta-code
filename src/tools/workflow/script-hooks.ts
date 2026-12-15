import { appendJournalEntry } from "./journal.ts";
import type {
  WorkflowToolCaller,
  WorkflowToolInfo,
  WorkflowToolResult,
} from "./types.ts";

export const MAX_ITEMS_PER_HELPER = 4096;

export class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(slots: number) {
    this.available = Math.max(1, slots);
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available++;
  }
}

function mcpText(content: unknown[]): string[] {
  return content.flatMap((part) =>
    part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
      ? [(part as { text: string }).text]
      : [],
  );
}

function mcpContentValue(content: unknown[]): unknown {
  const text = mcpText(content);
  if (text.length !== content.length || text.length === 0) return content;
  const joined = text.join("\n");
  try {
    return JSON.parse(joined);
  } catch {
    return joined;
  }
}

function mcpErrorText(result: { content: unknown[] }): string {
  return mcpText(result.content).join("\n").slice(0, 2000) || "MCP tool error";
}

export interface ScriptToolBindings {
  callTool?: WorkflowToolCaller;
  builtinToolNames?: readonly string[];
  listTools?: () => Promise<WorkflowToolInfo[]>;
}

export interface ToolHooksConfig {
  bindings: () => ScriptToolBindings;
  signal: () => AbortSignal;
  semaphore?: Semaphore;
  maxTotalToolCalls: number;
  track: <T>(pending: Promise<T>) => Promise<T>;
  journalPath?: string;
  abortError: () => Error;
}

export interface ToolHooks {
  callTool(
    name: string,
    args?: unknown,
    allowNonZeroExit?: boolean,
  ): Promise<unknown>;
  tools: object;
  listTools(): Promise<Array<{ name: string; description: string }>>;
  describeTool(name: unknown): Promise<WorkflowToolInfo | undefined>;
  resetToolInfo(): void;
}

export function createToolHooks(config: ToolHooksConfig): ToolHooks {
  let toolCallCounter = 0;
  const isBuiltin = (name: string) =>
    (config.bindings().builtinToolNames ?? []).includes(name);
  const isCallable = (name: string) =>
    isBuiltin(name) || name.startsWith("mcp__");

  const tools = new Proxy(Object.freeze({}), {
    get: (_target, name) =>
      typeof name === "string" && isCallable(name)
        ? (args?: unknown) => config.track(callTool(name, args))
        : undefined,
  });

  let toolInfo: Promise<WorkflowToolInfo[]> | undefined;
  function loadToolInfo(): Promise<WorkflowToolInfo[]> {
    const list = config.bindings().listTools;
    if (!list) return Promise.resolve([]);
    toolInfo ??= list().catch((error: unknown) => {
      toolInfo = undefined;
      throw error;
    });
    return toolInfo;
  }

  async function callTool(
    toolName: string,
    args?: unknown,
    allowNonZeroExit = false,
  ): Promise<unknown> {
    const call = config.bindings().callTool;
    if (!call) {
      throw new Error("tools are unavailable: no invoking tool scope.");
    }
    if (
      args !== undefined &&
      (!args || typeof args !== "object" || Array.isArray(args))
    ) {
      throw new Error(`tools.${toolName}() arguments must be an object.`);
    }
    const signal = config.signal();
    if (signal.aborted) throw config.abortError();
    if (toolCallCounter >= config.maxTotalToolCalls) {
      throw new Error(
        `Lifetime tool call cap of ${config.maxTotalToolCalls} reached.`,
      );
    }
    toolCallCounter++;
    if (config.semaphore) await config.semaphore.acquire();
    const startedAt = Date.now();
    const journal = (isError: boolean, error?: string) => {
      if (!config.journalPath) return;
      appendJournalEntry(config.journalPath, {
        kind: "tool_call",
        toolName,
        isError,
        durationMs: Date.now() - startedAt,
        ...(error ? { error } : {}),
      });
    };
    let result: WorkflowToolResult;
    try {
      if (signal.aborted) throw config.abortError();
      result = await call(toolName, (args ?? {}) as Record<string, unknown>);
    } catch (error) {
      journal(true, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      config.semaphore?.release();
    }
    if (result.isError) {
      const message = mcpErrorText(result);
      journal(true, message);
      const shellExited =
        allowNonZeroExit &&
        /^(?:Note: working directory [^\n]* instead\.\n)?Exit code: [1-9]\d*(?:\n|$)/.test(
          message,
        );
      if (!shellExited || signal.aborted)
        throw new Error(`${toolName} failed: ${message}`);
    } else {
      journal(false);
    }
    if (isBuiltin(toolName)) return mcpText(result.content).join("\n");
    return result.structuredContent ?? mcpContentValue(result.content);
  }

  return {
    callTool,
    tools,
    async listTools() {
      return (await loadToolInfo()).map(({ name, description }) => ({
        name,
        description,
      }));
    },
    async describeTool(name) {
      if (typeof name !== "string" || !name) {
        throw new Error("describeTool() requires a tool name string.");
      }
      return (await loadToolInfo()).find((tool) => tool.name === name);
    },
    resetToolInfo() {
      toolInfo = undefined;
    },
  };
}

async function collectResults(tasks: Promise<unknown>[]): Promise<unknown[]> {
  const outcomes = await Promise.allSettled(tasks);
  return outcomes.map((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}

export async function parallel(thunks: unknown): Promise<unknown[]> {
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

export async function pipeline(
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
