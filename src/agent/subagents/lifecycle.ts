import { clampToolReturnText } from "@/tools/impl/tool-return-clamp";
import { debugLog } from "@/utils/debug";
import { getErrorMessage } from "@/utils/error";
import {
  formatTaskNotification,
  type TaskNotification,
} from "@/utils/task-notifications";

export const SUBAGENT_WAIT_TIMEOUT_MS = 35 * 60_000;

export type SubagentTerminalStatus =
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out";

export type SubagentRowStatus =
  | "starting"
  | "running"
  | "idle"
  | SubagentTerminalStatus;

export type OpenSubagentStatusWriter = (
  initial: "starting",
) =>
  | ((
      status: SubagentRowStatus,
      report?: string,
      outcome?: SubagentOutcome,
    ) => unknown)
  | undefined;

export interface SubagentBackgroundJob {
  id: string;
  label: string;
}

export type SubagentLifecycleEvent =
  | { type: "model_output" }
  | { type: "turn_ended"; text: string; turnId?: string; isError?: boolean }
  | {
      type: "background_changed";
      jobs: SubagentBackgroundJob[];
      count?: number;
    }
  | { type: "woke" }
  | { type: "exited"; clean: boolean; error?: string }
  | { type: "error"; error: string }
  | { type: "stopped"; reason: string };

export interface SubagentOutcome {
  status: SubagentTerminalStatus;
  error?: string;
  errorCode?: string;
  exited: boolean;
}

type LifecycleNotification = Pick<
  TaskNotification,
  "status" | "summary" | "result" | "waitingOn" | "usage" | "progress"
>;

type LifecycleDelivery = Pick<
  SubagentLifecycleOptions,
  "outputFile" | "deliver" | "format" | "onActive" | "label"
>;

export interface SubagentLifecycleOptions {
  taskId: string;
  description: string;
  label?: "Agent" | "Dispatch" | "Handoff";
  outputFile?: string;
  waitTimeoutMs?: number;
  deferDelivery?: boolean;
  onActive?: () => void;
  openStatusWriter?: OpenSubagentStatusWriter;
  deliver?: (notification: string) => void;
  format?: (notification: TaskNotification) => string;
}

export interface SubagentTerminalDelivery {
  summary?: string;
  header?: string;
  error?: string;
  usage?: TaskNotification["usage"];
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function utcClock(time: number): string {
  return `${new Date(time).toISOString().slice(11, 16)} UTC`;
}

export function subagentTerminalSummary(
  description: string,
  status: SubagentTerminalStatus,
  label: SubagentLifecycleOptions["label"] = "Agent",
): string {
  return `${label} "${description}" ${status === "timed_out" ? "timed out" : status}`;
}

export class SubagentLifecycle {
  outcome?: SubagentOutcome;
  private readonly turns: string[] = [];
  private readonly turnIds = new Set<string>();
  private readonly listeners: Array<(outcome: SubagentOutcome) => void> = [];
  private readonly waitingListeners = new Set<() => void>();
  private jobs: SubagentBackgroundJob[] = [];
  private jobCount = 0;
  private hasModelOutput = false;
  private seq = 0;
  private isWaiting = false;
  private timer?: ReturnType<typeof setTimeout>;
  private note?: string;
  private terminalDelivered = false;
  private terminalPersistence?: Promise<void>;
  private delivery: LifecycleDelivery;
  private pendingNotifications?: LifecycleNotification[];

  private readonly writeStatus: ReturnType<OpenSubagentStatusWriter>;

  constructor(private readonly options: SubagentLifecycleOptions) {
    this.writeStatus = options.openStatusWriter?.("starting");
    this.delivery = options;
    this.pendingNotifications = options.deferDelivery ? [] : undefined;
  }

  attachDelivery(delivery: LifecycleDelivery): void {
    this.delivery = delivery;
    if (this.hasModelOutput) delivery.onActive?.();
    const pending = this.pendingNotifications ?? [];
    this.pendingNotifications = undefined;
    for (const notification of pending) this.emit(notification);
  }

  get taskOutput(): { taskId: string; outputFile: string } | undefined {
    const { outputFile } = this.delivery;
    return outputFile ? { taskId: this.options.taskId, outputFile } : undefined;
  }

  get status(): SubagentTerminalStatus | "starting" | "active" | "waiting" {
    if (this.outcome) return this.outcome.status;
    if (this.isWaiting) return "waiting";
    return this.hasModelOutput ? "active" : "starting";
  }

  get rowStatus(): SubagentRowStatus {
    const status = this.status;
    return status === "active"
      ? "running"
      : status === "waiting"
        ? "idle"
        : status;
  }

  get waiting(): boolean {
    return this.isWaiting;
  }

  get hasTurns(): boolean {
    return this.turns.length > 0;
  }

  onWaiting(listener: () => void): () => void {
    this.waitingListeners.add(listener);
    return () => this.waitingListeners.delete(listener);
  }

  onTerminal(listener: (outcome: SubagentOutcome) => void): void {
    if (this.outcome) listener(this.outcome);
    else this.listeners.push(listener);
  }

  assembledReport(): string {
    return [...this.turns, this.note ?? ""]
      .filter((part) => part.trim())
      .join("\n\n");
  }

  handle(event: SubagentLifecycleEvent): void {
    if (this.outcome) return;
    switch (event.type) {
      case "model_output":
        if (!this.hasModelOutput) {
          this.hasModelOutput = true;
          this.writeStatus?.("running");
          this.delivery.onActive?.();
        }
        return;
      case "turn_ended":
        this.turnEnded(event);
        return;
      case "background_changed":
        this.jobs = event.jobs;
        this.jobCount = event.count ?? event.jobs.length;
        return;
      case "woke":
        if (this.isWaiting && this.hasModelOutput)
          this.writeStatus?.("running");
        this.stopWaiting();
        return;
      case "exited":
        if (event.clean && this.isWaiting)
          this.finish({ status: "completed", exited: true });
        else
          this.finish({
            status: "failed",
            error: event.error ?? "Agent exited before a final result",
            exited: true,
          });
        return;
      case "error":
        this.finish({ status: "failed", error: event.error, exited: false });
        return;
      case "stopped":
        this.finish({ status: "stopped", error: event.reason, exited: true });
        return;
    }
  }

  settle(result: {
    success: boolean;
    partial?: boolean;
    report: string;
    error?: string;
    errorCode?: string;
    stopped?: boolean;
    timedOut?: boolean;
  }): SubagentOutcome {
    if (this.outcome) return this.outcome;
    if (!this.hasTurns) this.recordTurn(result.report);
    if (result.partial) {
      this.note =
        "[Partial result. Maximum turns reached. Resume with SendAgentMessage using the conversation ID.]";
    }
    return this.finish({
      status: result.timedOut
        ? "timed_out"
        : result.success
          ? "completed"
          : result.stopped
            ? "stopped"
            : "failed",
      ...(result.success
        ? {}
        : { error: result.error, errorCode: result.errorCode }),
      exited: true,
    });
  }

  async waitForTerminalPersistence(): Promise<void> {
    await this.terminalPersistence;
  }

  terminalResult(delivery: Pick<SubagentTerminalDelivery, "header" | "error">) {
    return [
      delivery.header ?? "",
      this.assembledReport(),
      delivery.error ?? this.outcome?.error ?? "",
    ]
      .filter((part) => part.trim())
      .join("\n\n");
  }

  deliverProgress(
    result: string,
    usage: { durationMs: number; toolUses: number },
    lastEventMs: number,
    progress: NonNullable<TaskNotification["progress"]>,
  ): void {
    if (this.outcome || this.waiting) return;
    const label = this.delivery.label ?? "Agent";
    const task = `${label} "${this.options.description}"`;
    const elapsed = `${Math.floor(usage.durationMs / 1000)}s elapsed`;
    this.emit({
      status: "running",
      progress,
      summary:
        progress === "assistant"
          ? `${task} sent a mid-run update (still running, ${elapsed})`
          : `${task} still running (${elapsed}, last event ${Math.floor(lastEventMs / 1000)}s ago)`,
      result,
      usage,
    });
  }

  deliverTerminal(delivery: SubagentTerminalDelivery = {}): boolean {
    if (!this.outcome || this.terminalDelivered) return false;
    this.terminalDelivered = true;
    this.emit({
      status: this.outcome.status,
      summary:
        delivery.summary ??
        subagentTerminalSummary(
          this.options.description,
          this.outcome.status,
          this.delivery.label,
        ),
      result: this.terminalResult(delivery),
      usage: delivery.usage,
    });
    return true;
  }

  recordTurn(text: string, turnId?: string): void {
    if (this.outcome || (turnId !== undefined && this.turnIds.has(turnId)))
      return;
    if (turnId !== undefined) this.turnIds.add(turnId);
    if (text.trim()) this.turns.push(text);
  }

  private turnEnded(event: {
    text: string;
    turnId?: string;
    isError?: boolean;
  }): void {
    if (event.turnId !== undefined && this.turnIds.has(event.turnId)) return;
    if (event.isError) {
      this.finish({
        status: "failed",
        error: event.text || "Agent turn failed",
        exited: false,
      });
      return;
    }
    this.recordTurn(event.text, event.turnId);
    if (this.jobCount === 0) {
      this.finish({ status: "completed", exited: false });
      return;
    }
    const timeoutMs = this.options.waitTimeoutMs ?? SUBAGENT_WAIT_TIMEOUT_MS;
    const { jobs, jobCount } = this;
    this.writeStatus?.("idle", this.assembledReport());
    this.stopWaiting();
    this.isWaiting = true;
    for (const listener of this.waitingListeners) listener();
    this.timer = setTimeout(
      () => this.waitTimedOut(jobs, jobCount, timeoutMs),
      timeoutMs,
    );
    const deadline = utcClock(Date.now() + timeoutMs);
    this.emit({
      status: "waiting",
      summary: `${this.delivery.label ?? "Agent"} "${this.options.description}" is waiting on ${plural(jobCount, "background job")}`,
      waitingOn: jobs.length
        ? jobs.map((job) => `${job.id}: ${job.label} (deadline ${deadline})`)
        : [`${plural(jobCount, "background job")} (deadline ${deadline})`],
      result: event.text,
    });
  }

  private waitTimedOut(
    jobs: SubagentBackgroundJob[],
    jobCount: number,
    timeoutMs: number,
  ): void {
    this.timer = undefined;
    if (this.outcome) return;
    const minutes = Math.round(timeoutMs / 60_000);
    this.note = `[Timed out after waiting ${plural(minutes, "minute")} on ${plural(jobCount, "background job")}${jobs.length ? ` (${jobs.map((job) => job.id).join(", ")})` : ""}. The background jobs and pending wakes were stopped; this is the report so far.]`;
    this.finish({ status: "timed_out", exited: false });
  }

  private stopWaiting(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.isWaiting = false;
  }

  private async persistTerminal(outcome: SubagentOutcome): Promise<void> {
    try {
      await this.writeStatus?.(
        outcome.status,
        this.assembledReport() || outcome.error,
        outcome,
      );
    } catch (error) {
      debugLog(
        "subagents",
        `Could not persist terminal status for task ${this.options.taskId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private finish(outcome: SubagentOutcome): SubagentOutcome {
    this.stopWaiting();
    this.outcome = outcome;
    this.terminalPersistence = this.persistTerminal(outcome);
    for (const listener of this.listeners) listener(outcome);
    return outcome;
  }

  private emit(notification: LifecycleNotification): void {
    if (this.pendingNotifications) {
      this.pendingNotifications.push(notification);
      return;
    }
    const { taskId } = this.options;
    const { deliver, format, outputFile } = this.delivery;
    if (!deliver) return;
    const seq = ++this.seq;
    const prefix = `${taskId}-seq${seq}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    deliver(
      (format ?? formatTaskNotification)({
        ...notification,
        taskId,
        seq,
        result: clampToolReturnText(notification.result, prefix),
        outputFile,
      }),
    );
  }
}
