import { addWorkflowRunCost, runBudgetExceeded } from "@/usage/run-budget";

export interface BudgetState {
  spent: number | null;
  limit: number | null;
}

export class ReplBudget {
  private readonly controller = new AbortController();
  private limit: number | null = null;
  private spent: number | null = 0;

  constructor(private readonly onChange: (state: BudgetState) => void) {}

  get signal() {
    return this.controller.signal;
  }

  snapshot() {
    const { spent, limit } = this;
    return {
      spent,
      limit,
      remaining:
        spent === null || limit === null ? null : Math.max(0, limit - spent),
    };
  }

  restore(state: BudgetState) {
    this.spent = state.spent;
    this.limit = state.limit;
    this.check();
  }

  setLimit(limit?: number) {
    if (limit === undefined) return;
    if (!Number.isFinite(limit) || limit < 0)
      throw new Error("maxCostUsd must be a non-negative number.");
    if (this.limit !== null && this.limit <= limit) return;
    this.limit = limit;
    this.record();
  }

  assertAvailable() {
    this.check();
    this.signal.throwIfAborted();
  }

  meter() {
    let charged = 0;
    return (cost: number | null | undefined) => {
      if (cost === undefined) return;
      if (cost === null || !Number.isFinite(cost) || cost < 0) {
        this.spent = null;
      } else if (cost > charged) {
        const delta = cost - charged;
        if (this.spent !== null) this.spent += delta;
        addWorkflowRunCost(delta);
        charged = cost;
      } else return;
      this.record();
    };
  }

  private record() {
    this.onChange(this.snapshot());
    this.check();
  }

  private check() {
    const unknown = this.limit !== null && this.spent === null;
    if (unknown || this.snapshot().remaining === 0 || runBudgetExceeded()) {
      this.controller.abort(
        Object.assign(
          new Error(
            unknown ? "Worker cost unavailable." : "Repl cost budget reached.",
          ),
          { code: unknown ? "cost_unavailable" : "budget_exceeded" },
        ),
      );
    }
  }
}
