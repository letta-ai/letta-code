import type { TurnInterruptionCause } from "@/agent/turn-recovery-policy";
import type { ExternalToolDefinition } from "@/tools/external-tool-types";
import { releaseToolExecutionContext } from "@/tools/tool-context-retention";
import type { TurnToolSelection } from "@/tools/tool-policy";
import type { LoopStatus, StopReasonType } from "@/types/protocol_v2";

export type ActiveTurnLoopStatus = Exclude<
  LoopStatus,
  "WAITING_ON_INPUT" | "EXECUTING_COMMAND"
>;

export type TurnOrigin = "message" | "approval_recovery";
export type { TurnInterruptionCause } from "@/agent/turn-recovery-policy";

export type TurnLease = Readonly<{
  id: string;
  signal: AbortSignal;
  toolSelection?: Readonly<TurnToolSelection>;
  inlineExternalTools?: Readonly<
    | {
        hash: string;
        connectionId: string;
        inlineToolOwner: string;
        tools: ReadonlyMap<string, ExternalToolDefinition>;
      }
    | {
        hash: string;
        connectionId?: never;
        inlineToolOwner?: never;
        tools: ReadonlyMap<string, never>;
      }
  >;
}>;

type IdleTurnState = {
  kind: "idle";
  loopStatus: "WAITING_ON_INPUT";
};

type RecoveringTurnState = {
  kind: "recovering";
  loopStatus: "WAITING_ON_INPUT";
  owner: symbol;
  pending: Set<symbol>;
  evictionRequested: boolean;
};

type CommandTurnState = {
  kind: "command";
  loopStatus: "EXECUTING_COMMAND";
};

type ActiveTurnState = {
  kind: "active";
  origin: TurnOrigin;
  lease: TurnLease;
  abortController: AbortController;
  loopStatus: ActiveTurnLoopStatus;
  workingDirectory: string;
  runId: string | null;
  executingToolCallIds: readonly string[];
  interruptionCause: TurnInterruptionCause | null;
};

type CancellingTurnState = {
  kind: "cancelling";
  origin: TurnOrigin;
  lease: TurnLease;
  abortController: AbortController;
  runId: string | null;
  executingToolCallIds: readonly string[];
  loopStatus: "WAITING_ON_INPUT";
  ownerFinished: boolean;
  externalSettlementPending: boolean;
  interruptionCause: TurnInterruptionCause;
};

type TurnState =
  | RecoveringTurnState
  | IdleTurnState
  | CommandTurnState
  | ActiveTurnState
  | CancellingTurnState;

export type TurnLifecycleSnapshot =
  | Pick<RecoveringTurnState, "kind" | "loopStatus">
  | IdleTurnState
  | CommandTurnState
  | Omit<ActiveTurnState, "abortController">
  | Omit<
      CancellingTurnState,
      "abortController" | "ownerFinished" | "externalSettlementPending"
    >;

export type TurnCancellationTransition = {
  transitioned: boolean;
  lease: TurnLease | null;
  runId: string | null;
  executingToolCallIds: readonly string[];
  interruptionCause: TurnInterruptionCause | null;
};

export type TurnCancellationSettlementTransition = {
  settled: boolean;
  released: boolean;
};

export type TurnFinishTransition = {
  finished: boolean;
  previousKind: "active" | "cancelling" | null;
  runId: string | null;
  interruptionCause: TurnInterruptionCause | null;
};

const IDLE_STATE: IdleTurnState = {
  kind: "idle",
  loopStatus: "WAITING_ON_INPUT",
};

export class TurnLifecycle {
  readonly #interruptedRecoveries = new WeakSet<TurnLease>();
  readonly #toolContextIds = new Set<string>();
  readonly #createId: () => string;
  #state: TurnState = IDLE_STATE;
  #lastStopReason: StopReasonType | null = null;

  constructor(createId: () => string = () => crypto.randomUUID()) {
    this.#createId = createId;
  }

  get kind(): TurnState["kind"] {
    return this.#state.kind;
  }

  get isProcessing(): boolean {
    return this.#state.kind === "active";
  }

  get cancelRequested(): boolean {
    return this.#state.kind === "cancelling";
  }

  get loopStatus(): LoopStatus {
    return this.#state.loopStatus;
  }

  get activeWorkingDirectory(): string | null {
    return this.#state.kind === "active" ? this.#state.workingDirectory : null;
  }

  get activeRunId(): string | null {
    return this.#state.kind === "active" ? this.#state.runId : null;
  }

  get executingToolCallIds(): readonly string[] {
    return this.#state.kind === "active" || this.#state.kind === "cancelling"
      ? this.#state.executingToolCallIds
      : [];
  }

  get lastStopReason(): StopReasonType | null {
    return this.#lastStopReason;
  }

  get currentLease(): TurnLease | null {
    if (this.#state.kind === "active") {
      return this.#state.lease;
    }
    if (this.#state.kind === "cancelling" && !this.#state.ownerFinished) {
      return this.#state.lease;
    }
    return null;
  }

  snapshot(): TurnLifecycleSnapshot {
    const state = this.#state;
    if (state.kind === "active") {
      return {
        kind: state.kind,
        origin: state.origin,
        lease: state.lease,
        loopStatus: state.loopStatus,
        workingDirectory: state.workingDirectory,
        runId: state.runId,
        executingToolCallIds: [...state.executingToolCallIds],
        interruptionCause: state.interruptionCause,
      };
    }
    if (state.kind === "cancelling") {
      return {
        kind: state.kind,
        origin: state.origin,
        lease: state.lease,
        runId: state.runId,
        executingToolCallIds: [...state.executingToolCallIds],
        loopStatus: state.loopStatus,
        interruptionCause: state.interruptionCause,
      };
    }
    if (state.kind === "recovering") {
      return { kind: state.kind, loopStatus: state.loopStatus };
    }
    return { ...state };
  }

  beginRecovery(): symbol | null {
    const state = this.#state;
    if (state.kind !== "idle" && state.kind !== "recovering") return null;
    const owner = Symbol();
    if (state.kind === "recovering") {
      state.pending.add(owner);
      state.owner = owner;
    } else {
      this.#state = {
        kind: "recovering",
        loopStatus: "WAITING_ON_INPUT",
        owner,
        pending: new Set([owner]),
        evictionRequested: false,
      };
    }
    return owner;
  }

  isRecovering(owner: symbol): boolean {
    return (
      this.#state.kind === "recovering" &&
      this.#state.owner === owner &&
      this.#state.pending.has(owner)
    );
  }

  requestIdleEviction(): boolean {
    if (this.#state.kind === "recovering") this.#state.evictionRequested = true;
    return this.#state.kind === "idle";
  }

  finishRecovery(owner: symbol): "evict" | "idle" | "pending" | "stale" {
    const state = this.#state;
    if (state.kind !== "recovering" || !state.pending.delete(owner))
      return "stale";
    if (state.pending.size) return "pending";
    this.#state = IDLE_STATE;
    return state.evictionRequested ? "evict" : "idle";
  }

  begin(options: {
    recoveryOwner?: symbol;
    toolSelection?: TurnToolSelection;
    inlineExternalTools?: TurnLease["inlineExternalTools"];
    origin: TurnOrigin;
    workingDirectory: string;
    initialStatus?: ActiveTurnLoopStatus;
    abortController?: AbortController;
    executingToolCallIds?: readonly string[];
  }): TurnLease {
    if (
      options.recoveryOwner !== undefined &&
      !this.isRecovering(options.recoveryOwner)
    ) {
      throw new Error("Stale recovery owner");
    }
    if (
      this.#state.kind === "active" ||
      this.#state.kind === "cancelling" ||
      (this.#state.kind === "recovering" &&
        options.origin !== "message" &&
        !options.recoveryOwner)
    ) {
      throw new Error(
        `Cannot begin a turn while lifecycle is ${this.#state.kind}`,
      );
    }

    const abortController = options.abortController ?? new AbortController();
    const lease = Object.freeze({
      id: this.#createId(),
      signal: abortController.signal,
      toolSelection: options.toolSelection,
      inlineExternalTools: options.inlineExternalTools,
    });
    this.#state = {
      kind: "active",
      origin: options.origin,
      lease,
      abortController,
      loopStatus: options.initialStatus ?? "SENDING_API_REQUEST",
      workingDirectory: options.workingDirectory,
      runId: null,
      executingToolCallIds: [...(options.executingToolCallIds ?? [])],
      interruptionCause: null,
    };
    this.#lastStopReason = null;
    return lease;
  }

  isCurrent(lease: TurnLease): boolean {
    return (
      (this.#state.kind === "active" || this.#state.kind === "cancelling") &&
      (this.#state.kind !== "cancelling" || !this.#state.ownerFinished) &&
      this.#state.lease.id === lease.id
    );
  }

  setStatus(lease: TurnLease, status: ActiveTurnLoopStatus): boolean {
    if (this.#state.kind !== "active" || !this.isCurrent(lease)) {
      return false;
    }
    if (this.#state.loopStatus === status) {
      return false;
    }
    this.#state = { ...this.#state, loopStatus: status };
    return true;
  }

  setRunId(lease: TurnLease, runId: string | null): boolean {
    if (this.#state.kind !== "active" || !this.isCurrent(lease)) {
      return false;
    }
    if (this.#state.runId === runId) {
      return false;
    }
    this.#state = { ...this.#state, runId };
    return true;
  }

  setExecutingToolCallIds(
    lease: TurnLease,
    toolCallIds: readonly string[],
  ): boolean {
    if (this.#state.kind !== "active" || !this.isCurrent(lease)) {
      return false;
    }
    this.#state = {
      ...this.#state,
      executingToolCallIds: [...toolCallIds],
    };
    return true;
  }

  recordStopReason(lease: TurnLease, stopReason: StopReasonType): boolean {
    if (this.#state.kind !== "active" || !this.isCurrent(lease)) {
      return false;
    }
    this.#lastStopReason = stopReason;
    return true;
  }

  startCommand(): boolean {
    if (this.#state.kind !== "idle") {
      return false;
    }
    this.#state = {
      kind: "command",
      loopStatus: "EXECUTING_COMMAND",
    };
    return true;
  }

  finishCommand(): boolean {
    if (this.#state.kind !== "command") {
      return false;
    }
    this.#state = IDLE_STATE;
    return true;
  }

  markTransportInterruption(lease: TurnLease): boolean {
    if (this.#state.kind !== "active" || !this.isCurrent(lease)) return false;
    if (this.#state.interruptionCause !== null) return false;
    this.#state = { ...this.#state, interruptionCause: "transport" };
    return true;
  }

  isTransportInterruptedRecovery(lease: TurnLease): boolean {
    const state = this.#state;
    return (
      this.#interruptedRecoveries.has(lease) ||
      ((state.kind === "active" || state.kind === "cancelling") &&
        state.lease === lease &&
        state.origin === "approval_recovery" &&
        state.interruptionCause === "transport")
    );
  }

  getInterruptionCause(lease: TurnLease): TurnInterruptionCause | null {
    if (
      (this.#state.kind !== "active" && this.#state.kind !== "cancelling") ||
      this.#state.lease.id !== lease.id
    ) {
      return null;
    }
    return this.#state.interruptionCause;
  }

  requestCancellation(options: {
    cause: TurnInterruptionCause;
    waitForExternalSettlement?: boolean;
  }): TurnCancellationTransition {
    const state = this.#state;
    if (state.kind === "cancelling") {
      if (options.cause === "explicit_user") {
        this.#state = {
          ...state,
          interruptionCause: "explicit_user",
          externalSettlementPending:
            state.externalSettlementPending ||
            options.waitForExternalSettlement === true,
        };
      }
      return {
        transitioned: false,
        lease: state.lease,
        runId: state.runId,
        executingToolCallIds: [...state.executingToolCallIds],
        interruptionCause:
          options.cause === "explicit_user"
            ? "explicit_user"
            : state.interruptionCause,
      };
    }
    if (state.kind !== "active") {
      return {
        transitioned: false,
        lease: null,
        runId: null,
        executingToolCallIds: [],
        interruptionCause: null,
      };
    }

    if (!state.abortController.signal.aborted) {
      state.abortController.abort();
    }
    const interruptionCause =
      options.cause === "explicit_user"
        ? "explicit_user"
        : (state.interruptionCause ?? options.cause);
    this.#lastStopReason = "cancelled";
    this.#state = {
      kind: "cancelling",
      origin: state.origin,
      lease: state.lease,
      abortController: state.abortController,
      runId: state.runId,
      executingToolCallIds: [...state.executingToolCallIds],
      loopStatus: "WAITING_ON_INPUT",
      ownerFinished: false,
      externalSettlementPending: options.waitForExternalSettlement === true,
      interruptionCause,
    };
    return {
      transitioned: true,
      lease: state.lease,
      runId: state.runId,
      executingToolCallIds: [...state.executingToolCallIds],
      interruptionCause,
    };
  }

  ownToolExecutionContext(lease: TurnLease, contextId: string): void {
    if (this.isCurrent(lease)) this.#toolContextIds.add(contextId);
    else releaseToolExecutionContext(contextId);
  }

  #releaseToolContexts(): void {
    for (const id of this.#toolContextIds) releaseToolExecutionContext(id);
    this.#toolContextIds.clear();
  }

  finish(lease: TurnLease, stopReason: StopReasonType): TurnFinishTransition {
    const state = this.#state;
    if (
      (state.kind !== "active" && state.kind !== "cancelling") ||
      state.lease.id !== lease.id ||
      (state.kind === "cancelling" && state.ownerFinished)
    ) {
      return {
        finished: false,
        previousKind: null,
        runId: null,
        interruptionCause: null,
      };
    }

    if (this.isTransportInterruptedRecovery(lease)) {
      this.#interruptedRecoveries.add(lease);
    }
    this.#releaseToolContexts();
    this.#lastStopReason = stopReason;
    if (state.kind === "cancelling" && state.externalSettlementPending) {
      this.#state = {
        ...state,
        ownerFinished: true,
      };
    } else {
      this.#state = IDLE_STATE;
    }
    return {
      finished: true,
      previousKind: state.kind,
      runId: state.runId,
      interruptionCause: state.interruptionCause,
    };
  }

  settleCancellation(lease: TurnLease): TurnCancellationSettlementTransition {
    const state = this.#state;
    if (
      state.kind !== "cancelling" ||
      state.lease.id !== lease.id ||
      !state.externalSettlementPending
    ) {
      return { settled: false, released: false };
    }

    if (state.ownerFinished) {
      this.#state = IDLE_STATE;
      return { settled: true, released: true };
    }

    this.#state = {
      ...state,
      externalSettlementPending: false,
    };
    return { settled: true, released: false };
  }

  reset(stopReason: StopReasonType = "cancelled"): TurnFinishTransition {
    const state = this.#state;
    if (state.kind === "active" || state.kind === "cancelling") {
      if (!state.abortController.signal.aborted) {
        state.abortController.abort();
      }
      this.#releaseToolContexts();
      this.#lastStopReason = stopReason;
      this.#state = IDLE_STATE;
      return {
        finished: true,
        previousKind: state.kind,
        runId: state.runId,
        interruptionCause: state.interruptionCause,
      };
    }

    this.#state = IDLE_STATE;
    return {
      finished: false,
      previousKind: null,
      runId: null,
      interruptionCause: null,
    };
  }
}
