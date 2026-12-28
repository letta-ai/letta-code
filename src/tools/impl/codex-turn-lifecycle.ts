import type { SubagentResult } from "@/agent/subagents";
import {
  type OpenSubagentStatusWriter,
  type SubagentBackgroundJob,
  SubagentLifecycle,
} from "@/agent/subagents/lifecycle";
import type { ExternalTraceContext } from "./external-llm-trace-session";
import { tokenCount } from "./external-token-usage";

export interface CodexTurnLifecycleOptions {
  lifecycle?: SubagentLifecycle;
  openStatusWriter?: OpenSubagentStatusWriter;
  scrubText?: (text: string) => string;
  traceContext?: ExternalTraceContext;
  threadName?: string;
  parentAgentId: string;
  model?: string;
}

import {
  asRecord,
  errorMessage,
  readString,
} from "./codex-app-server-payloads";

export class CodexTurnLifecycle {
  readonly lifecycle: SubagentLifecycle;
  readonly completion: Promise<SubagentResult>;
  private readonly jobs = new Map<string, SubagentBackgroundJob>();
  private readonly retryReports = new Set<string>();
  private result: SubagentResult;
  private priorTokens?: number;
  private totalTokens?: number;

  constructor(
    private readonly options: CodexTurnLifecycleOptions,
    threadId?: string,
  ) {
    this.result = {
      agentId: threadId ? `codex_${threadId}` : options.parentAgentId,
      runtimeSessionId: threadId,
      model: options.model,
      report: "",
      success: false,
    };
    this.lifecycle =
      options.lifecycle ??
      new SubagentLifecycle({
        taskId: options.traceContext?.task_id ?? threadId ?? "codex",
        description: options.threadName ?? "Continue codex session",
        openStatusWriter: options.openStatusWriter,
        deferDelivery: Boolean(options.openStatusWriter),
      });
    const { promise, resolve } = Promise.withResolvers<SubagentResult>();
    this.completion = promise;
    this.lifecycle.onTerminal((outcome) =>
      resolve({
        ...this.result,
        totalTokens: this.totalTokens,
        success: outcome.status === "completed",
        report: this.lifecycle.assembledReport(),
        error: outcome.error,
      }),
    );
  }

  modelOutput(): void {
    this.lifecycle.handle({ type: "model_output" });
  }

  recordTokenUsage(value: unknown): void {
    const usage = asRecord(value);
    const total = tokenCount(asRecord(usage?.total)?.totalTokens);
    const last = tokenCount(asRecord(usage?.last)?.totalTokens);
    if (total === undefined || last === undefined || last > total) return;
    this.priorTokens ??= total - last;
    this.totalTokens = Math.max(
      this.totalTokens ?? 0,
      total - this.priorTokens,
    );
  }

  recordJobStates(item: Record<string, unknown>): void {
    if (item.type !== "collabAgentToolCall") return;
    for (const [id, state] of Object.entries(
      asRecord(item.agentsStates) ?? {},
    )) {
      const status = readString(asRecord(state), "status");
      if (!status) continue;
      if (status === "running" || status === "pendingInit")
        this.jobs.set(id, { id, label: "Codex child agent" });
      else this.jobs.delete(id);
    }
  }

  recordRetryReport(report: string): void {
    if (report.trim()) this.retryReports.add(report);
  }

  finish(result: SubagentResult, turnId: string, stopped = false): void {
    if (this.lifecycle.outcome) return;
    this.recordRetryReport(result.report);
    const text = this.scrub([...this.retryReports].join("\n\n"));
    this.retryReports.clear();
    this.result = { ...result, report: text, error: this.scrub(result.error) };
    if (!result.success || stopped) {
      this.lifecycle.recordTurn(text);
      this.lifecycle.settle({
        success: false,
        stopped,
        report: "",
        error: this.result.error,
        errorCode: this.result.errorCode,
      });
      return;
    }
    this.lifecycle.handle({
      type: "background_changed",
      jobs: [...this.jobs.values()],
    });
    this.lifecycle.handle({ type: "turn_ended", turnId, text });
  }

  fail(error: unknown, stopped = false): void {
    this.lifecycle.recordTurn(this.scrub([...this.retryReports].join("\n\n")));
    this.retryReports.clear();
    this.lifecycle.handle(
      stopped
        ? { type: "stopped", reason: this.scrub(errorMessage(error)) }
        : { type: "error", error: this.scrub(errorMessage(error)) },
    );
  }

  stop(): void {
    this.fail("Codex turn cancelled", true);
  }

  private scrub(text: string): string;
  private scrub(text: string | undefined): string | undefined;
  private scrub(text: string | undefined): string | undefined {
    return text === undefined
      ? undefined
      : (this.options.scrubText?.(text) ?? text);
  }
}
