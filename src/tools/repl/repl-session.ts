import { createHash } from "node:crypto";
import { format } from "node:util";
import vm from "node:vm";
import {
  type ReplTurnRecord,
  ReplWorker,
  type ReplWorkerInfo,
} from "@/tools/repl/repl-worker";
import { validateAgentOptions } from "@/tools/workflow/agent-options";
import {
  createToolHooks,
  parallel,
  pipeline,
  type ScriptToolBindings,
  Semaphore,
} from "@/tools/workflow/script-hooks";
import type { AgentCallOptions, SubagentSpawner } from "@/tools/workflow/types";
import { ReplBudget } from "./repl-budget";
import { ReplJournal } from "./repl-journal";

const MAX_CONCURRENT_TOOL_CALLS = 16;
const MAX_SESSION_TOOL_CALLS = 10_000;
const MAX_BACKLOG_LOGS = 200;
const SESSION_ABORTED = "Repl session was reset.";

export interface ReplSpawnerHandle {
  spawner: SubagentSpawner;
  refresh?: () => Promise<void>;
  cleanup(): Promise<void>;
}

export interface ReplToolScope extends ScriptToolBindings {
  cleanup(): Promise<void>;
}

export interface ReplSessionDeps {
  sessionKey?: string;
  maxCostUsd?: number;
  createSpawner?: () => Promise<ReplSpawnerHandle>;
  spawner?: SubagentSpawner & { cleanup?(): Promise<void> };
  onWorkerSettled?: (worker: ReplWorker, turn: ReplTurnRecord) => void;
  workerRetryDelayMs?: number;
}

export interface ReplCellOptions {
  maxCostUsd?: number;
  args?: unknown;
  signal?: AbortSignal;
  scope?: ReplToolScope;
  onLog?: (message: string) => void;
}

export interface ReplCellResult {
  result: unknown;
  output: string[];
}

interface ScopeEntry {
  scope: ReplToolScope;
  activeCells: number;
  replaced: boolean;
}

const USES_AGENT = /\bagent\s*(?:\.\s*start\b|\()/;

export class ReplSession {
  readonly agent: {
    (prompt: string, options?: AgentCallOptions): Promise<unknown>;
    start(prompt: string, options?: AgentCallOptions): ReplWorker;
    get(id: string): ReplWorker | undefined;
    list(): ReplWorkerInfo[];
  };
  readonly ready: Promise<void>;
  private readonly journal?: ReplJournal;
  private readonly meter: ReplBudget;
  private loading = false;
  private readonly deps: ReplSessionDeps;
  private readonly context: vm.Context;
  private readonly workers = new Map<string, ReplWorker>();
  private readonly lifetime = new AbortController();
  private readonly logSinks: Array<(message: string) => void> = [];
  private backlog: string[] = [];
  private spawnerHandle: Promise<ReplSpawnerHandle> | undefined;
  private currentScope: ScopeEntry | null = null;
  private workerCounter = 0;
  private callCounter = 0;
  private cellCounter = 0;
  private activeCellCount = 0;
  private closed = false;
  private readonly toolHooksReset: () => void;

  constructor(deps: ReplSessionDeps) {
    this.deps = deps;
    if (deps.sessionKey !== undefined)
      this.journal = new ReplJournal(deps.sessionKey);
    this.meter = new ReplBudget((budget) =>
      this.journal?.append({ kind: "budget", budget }),
    );
    const spawner = deps.spawner;
    if (spawner) {
      this.spawnerHandle = Promise.resolve({
        spawner,
        cleanup: async () => spawner.cleanup?.(),
      });
    } else if (!deps.createSpawner)
      throw new Error("A worker spawner is required.");
    this.ready = this.restore();
    void this.ready.catch(() => {});
    const toolHooks = createToolHooks({
      bindings: () => this.currentScope?.scope ?? {},
      signal: () => this.lifetime.signal,
      semaphore: new Semaphore(MAX_CONCURRENT_TOOL_CALLS),
      maxTotalToolCalls: MAX_SESSION_TOOL_CALLS,
      track: (pending) => {
        void pending.catch(() => {});
        return pending;
      },
      abortError: () => new Error(SESSION_ABORTED),
    });
    this.toolHooksReset = toolHooks.resetToolInfo;

    const start = (prompt: unknown, options?: unknown) =>
      this.startWorker(prompt, options);
    this.agent = Object.assign(
      (prompt: unknown, options?: unknown) => start(prompt, options).result(),
      {
        start,
        get: (id: unknown) => this.findWorker(id),
        list: (): ReplWorkerInfo[] =>
          [...this.workers.values()].map((worker) => worker.info()),
      },
    );
    const log = (...messages: unknown[]) => this.log(format(...messages));
    const session = this;
    this.context = vm.createContext({
      tools: toolHooks.tools,
      listTools: toolHooks.listTools,
      describeTool: toolHooks.describeTool,
      agent: this.agent,
      get budget() {
        return session.budget;
      },
      parallel,
      pipeline,
      console: { log, warn: log, error: log, info: log },
    });
  }

  private async restore() {
    if (this.journal) {
      this.loading = true;
      const { workers, cellIndex, budget } = await this.journal.load();
      this.cellCounter = cellIndex;
      if (budget) this.meter.restore(budget);
      for (const state of workers.values()) {
        const { id, status, temporary, conversationId, ...options } = state;
        this.workerCounter = Math.max(this.workerCounter, Number(id.slice(1)));
        if (status === "stopped" || !conversationId) continue;
        this.registerWorker(
          id,
          null,
          validateAgentOptions({ ...options, conversationId }),
          temporary,
        );
      }
      this.loading = false;
    }
    this.meter.setLimit(this.deps.maxCostUsd);
  }

  get budget() {
    return this.meter.snapshot();
  }

  async flush() {
    await this.ready;
    await this.journal?.flush();
  }

  get activeCells(): number {
    return this.activeCellCount;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  workerInfo(): ReplWorkerInfo[] {
    return [...this.workers.values()].map((worker) => worker.info());
  }

  async runCell(
    code: string,
    options: ReplCellOptions = {},
  ): Promise<ReplCellResult> {
    try {
      await this.ready;
      if (this.closed) throw new Error(SESSION_ABORTED);
      this.meter.setLimit(options.maxCostUsd);
    } catch (error) {
      await options.scope?.cleanup();
      throw error;
    }
    const cellIndex = ++this.cellCounter;
    const started = Date.now();
    let success = false;
    this.journal?.append({
      kind: "cell",
      index: cellIndex,
      codeHash: createHash("sha256").update(code).digest("hex"),
    });
    const output: string[] = [];
    const sink = (message: string) => {
      output.push(message);
      options.onLog?.(message);
    };
    for (const message of this.backlog.splice(0)) sink(message);
    this.logSinks.push(sink);
    this.activeCellCount++;
    const scopeEntry = options.scope ? this.adoptScope(options.scope) : null;
    const signal = options.signal ?? new AbortController().signal;
    let abortCell = () => {};
    try {
      if (this.journal) await this.journal.flush();
      if (USES_AGENT.test(code) || this.hasLiveWorkers()) {
        await this.captureSpawnerContext();
      }
      const wrapped = `(async (args) => {\n${code}\n})`;
      let script: vm.Script;
      try {
        script = new vm.Script(wrapped, {
          filename: `repl-cell-${cellIndex}.js`,
        });
      } catch (error) {
        throw new Error(
          `Repl cell failed to parse (cells are plain JavaScript, not TypeScript): ${String(error)}`,
        );
      }
      let pending: Promise<unknown>;
      try {
        const cell = script.runInContext(this.context) as (
          args: unknown,
        ) => Promise<unknown>;
        pending = Promise.resolve(cell(options.args));
      } catch (error) {
        if ((error as { name?: string }).name === "SyntaxError") {
          throw new Error(
            `Repl cell failed to parse (cells are plain JavaScript, not TypeScript): ${String(error)}`,
          );
        }
        throw error;
      }
      void pending.catch(() => {});
      const aborted = new Promise<never>((_resolve, reject) => {
        abortCell = () => reject(new Error("Repl cell aborted."));
        if (signal.aborted || this.lifetime.signal.aborted) abortCell();
        signal.addEventListener("abort", abortCell, { once: true });
        this.lifetime.signal.addEventListener("abort", abortCell, {
          once: true,
        });
      });
      void aborted.catch(() => {});
      const result = await Promise.race([pending, aborted]);
      success = true;
      return { result, output };
    } finally {
      signal.removeEventListener("abort", abortCell);
      this.lifetime.signal.removeEventListener("abort", abortCell);
      this.activeCellCount--;
      const index = this.logSinks.lastIndexOf(sink);
      if (index >= 0) this.logSinks.splice(index, 1);
      if (scopeEntry) this.releaseScope(scopeEntry);
      if (this.journal) {
        this.journal.append({
          kind: "outcome",
          index: cellIndex,
          success,
          durationMs: Date.now() - started,
        });
        await this.journal.flush();
      }
    }
  }

  async close(reset = false): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort(new Error(SESSION_ABORTED));
    await this.ready;
    const stops = await Promise.allSettled(
      [...this.workers.values()].map((worker) => worker.stop()),
    );
    const scope = this.currentScope;
    this.currentScope = null;
    await scope?.scope.cleanup().catch(() => undefined);
    const handle = this.spawnerHandle;
    this.spawnerHandle = undefined;
    await handle?.then((resolved) => resolved.cleanup()).catch(() => undefined);
    const failed = stops.find((stop) => stop.status === "rejected");
    if (failed) throw failed.reason;
    if (reset) this.journal?.append({ kind: "reset" });
    await this.journal?.flush();
  }

  private startWorker(prompt: unknown, callOptions?: unknown): ReplWorker {
    if (this.closed) throw new Error(SESSION_ABORTED);
    if (this.loading)
      throw new Error("Await session.ready before starting workers.");
    this.meter.assertAvailable();
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("agent() requires a non-empty prompt string.");
    }
    const options = validateAgentOptions(callOptions);
    if (options.conversationId) {
      const existing = [...this.workers.values()].find(
        (worker) =>
          worker.status !== "stopped" &&
          worker.conversationId === options.conversationId &&
          worker.harness === (options.harness ?? "letta"),
      );
      if (existing) {
        throw new Error(
          `Conversation ${options.conversationId} is already worker ${existing.id}; use agent.get("${existing.id}").send(...).`,
        );
      }
    }
    return this.registerWorker(`w${++this.workerCounter}`, prompt, options);
  }

  private registerWorker(
    id: string,
    prompt: string | null,
    options: AgentCallOptions,
    temporary = false,
  ) {
    const worker = new ReplWorker(
      {
        id,
        temporary,
        budget: this.meter,
        onChange: (worker) => {
          if (!this.closed || worker.temporary)
            this.journal?.append({ kind: "worker", worker });
        },
        getSpawner: async () => (await this.getSpawner()).spawner,
        nextCallIndex: () => this.callCounter++,
        onSettled: (settled, turn) =>
          this.deps.onWorkerSettled?.(settled, turn),
        ...(this.deps.workerRetryDelayMs !== undefined
          ? { retryDelayMs: this.deps.workerRetryDelayMs }
          : {}),
      },
      prompt,
      options,
    );
    this.workers.set(id, worker);
    return worker;
  }

  private findWorker(id: unknown): ReplWorker | undefined {
    if (typeof id !== "string") return undefined;
    const direct = this.workers.get(id);
    if (direct) return direct;
    for (const worker of this.workers.values()) {
      if (worker.conversationId === id || worker.label === id) return worker;
    }
    return undefined;
  }

  private hasLiveWorkers(): boolean {
    for (const worker of this.workers.values()) {
      if (worker.status !== "stopped") return true;
    }
    return false;
  }

  private async captureSpawnerContext(): Promise<void> {
    const existing = this.spawnerHandle;
    const handle = await this.getSpawner();
    if (existing) await handle.refresh?.();
  }

  private getSpawner(): Promise<ReplSpawnerHandle> {
    if (this.closed) return Promise.reject(new Error(SESSION_ABORTED));
    if (this.spawnerHandle) return this.spawnerHandle;
    if (!this.deps.createSpawner)
      throw new Error("A worker spawner is required.");
    this.spawnerHandle = this.deps.createSpawner().catch((error) => {
      this.spawnerHandle = undefined;
      throw error;
    });
    return this.spawnerHandle;
  }

  private log(message: string): void {
    const sink = this.logSinks.at(-1);
    if (sink) {
      sink(message);
      return;
    }
    this.backlog.push(message);
    if (this.backlog.length > MAX_BACKLOG_LOGS) this.backlog.shift();
  }

  private adoptScope(scope: ReplToolScope): ScopeEntry {
    const previous = this.currentScope;
    const entry: ScopeEntry = { scope, activeCells: 1, replaced: false };
    this.currentScope = entry;
    this.toolHooksReset();
    if (previous) {
      previous.replaced = true;
      if (previous.activeCells === 0) {
        void previous.scope.cleanup().catch(() => undefined);
      }
    }
    return entry;
  }

  private releaseScope(entry: ScopeEntry): void {
    entry.activeCells--;
    if (entry.replaced && entry.activeCells === 0) {
      void entry.scope.cleanup().catch(() => undefined);
    }
  }
}
