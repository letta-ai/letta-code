import type { ApprovalResult } from "@/agent/approval-execution";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import type { RecoveryLineageSidecar } from "@/websocket/listener/recovery-lineage-sidecar";
import { jsonParts } from "@/websocket/listener/state/journal-json";
import {
  INLINE_BYTES,
  type StateOp,
  type StateValue,
} from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { digest } from "@/websocket/listener/state/state-files";

export type TurnEvidence =
  | ApprovalResult
  | NonNullable<
      NonNullable<InterruptedTurnRecord["teleport"]>["continuation"]
    >["approvals"][number];
type Link = { $toolResult: string; tool_call_id: string; fields: string[] };
function immutableEvidence<T>(value: T): T {
  if (Array.isArray(value))
    return Object.freeze(value.map(immutableEvidence)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.freeze(
    Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        immutableEvidence(field),
      ]),
    ),
  ) as T;
}
type Header = InterruptedTurnRecord | RecoveryLineageSidecar;
function inline(value: TurnEvidence): string {
  const parts: string[] = [];
  let bytes = 0;
  for (const part of jsonParts(value)) {
    bytes += Buffer.byteLength(part);
    if (bytes > INLINE_BYTES)
      throw new Error("Tool result must be staged before the checkpoint");
    parts.push(part);
  }
  return parts.join("");
}
function sameValue(
  left: StateValue | null | undefined,
  right: StateValue,
): boolean {
  return (
    left === right ||
    (!!left &&
      typeof left === "object" &&
      typeof right === "object" &&
      left.sha256 === right.sha256)
  );
}

type Stage = Awaited<ReturnType<ListenerStateStore["stageJson"]>>;

export class JournalTurnValues {
  private readonly staged = new WeakMap<
    object,
    {
      ready: Promise<Stage>;
      stage?: Stage;
      evidence: TurnEvidence;
      users: number;
    }
  >();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly links = new WeakMap<object, { ref: Link; row: StateOp }>();
  private readonly loaded = new WeakMap<StateOp, TurnEvidence>();
  private readonly cold = new Map<string, Set<StateOp>>();
  constructor(
    private store: Pick<
      ListenerStateStore,
      "values" | "read" | "rows" | "stageJson"
    >,
  ) {
    for (const row of store.rows("tool_results")) this.registerCold(row);
  }
  private registerCold(row: StateOp): void {
    if (typeof row.value !== "object" || !row.value) return;
    const rows = this.cold.get(row.scope) ?? new Set<StateOp>();
    rows.add(row);
    this.cold.set(row.scope, rows);
  }
  async stage(results: readonly TurnEvidence[]): Promise<Disposable> {
    const held: TurnEvidence[] = [];
    const release = () => {
      for (const result of held.splice(0)) {
        const entry = this.staged.get(result);
        if (entry && --entry.users === 0 && !entry.stage?.release())
          this.staged.delete(result);
      }
    };
    try {
      for (const result of results) {
        if (this.links.has(result)) continue;
        let entry = this.staged.get(result);
        if (!entry || entry.users === 0) {
          const evidence = entry?.evidence ?? immutableEvidence(result);
          entry = {
            ready: this.store.stageJson(evidence, entry?.stage?.value),
            evidence,
            users: 0,
          };
          this.staged.set(result, entry);
        }
        entry.users++;
        held.push(result);
        entry.stage ??= await entry.ready;
      }
      return { [Symbol.dispose]: release };
    } catch (error) {
      release();
      throw error;
    }
  }
  materialize(scope: string): Promise<void> | undefined {
    const rows = this.cold.get(scope);
    if (!rows) return;
    const existing = this.loading.get(scope);
    if (existing) return existing;
    const flight = this.load(scope, rows).finally(() =>
      this.loading.delete(scope),
    );
    this.loading.set(scope, flight);
    return flight;
  }
  private async load(scope: string, rows: Set<StateOp>): Promise<void> {
    for (const row of rows) {
      if (this.store.read(row.table, row.key) === row && row.value) {
        const result = JSON.parse(
          await this.store.values.read(row.value),
        ) as TurnEvidence;
        this.loaded.set(row, immutableEvidence(result));
      }
      rows.delete(row);
    }
    if (!rows.size) this.cold.delete(scope);
  }
  encode(
    record: Header,
    scope: string,
    lineage: string | null,
    ops: Map<string, StateOp>,
    results: Map<string, TurnEvidence>,
  ): string {
    return JSON.stringify(record, (_key, result) => {
      if (!result || typeof result.tool_call_id !== "string") return result;
      const linked = this.links.get(result);
      if (
        linked &&
        linked.row.scope === scope &&
        this.store.read("tool_results", linked.ref.$toolResult) === linked.row
      )
        return linked.ref;
      const staged = this.staged.get(result);
      const value = linked?.row.value ?? staged?.stage?.value ?? inline(result);
      const id = result.tool_call_id as string;
      let key = JSON.stringify([scope, lineage, id]);
      const prior = ops.get(key) ?? this.store.read("tool_results", key);
      if (prior && !sameValue(prior.value, value)) {
        key = JSON.stringify([
          scope,
          lineage,
          id,
          typeof value === "string" ? digest(value) : value.sha256,
        ]);
      }
      if (!sameValue(this.store.read("tool_results", key)?.value, value))
        ops.set(key, { table: "tool_results", scope, key, value });
      const evidence = linked
        ? this.loaded.get(linked.row)
        : (staged?.evidence ?? immutableEvidence(result));
      if (evidence) results.set(key, evidence);
      return {
        $toolResult: key,
        tool_call_id: id,
        fields: Object.keys(result),
      } satisfies Link;
    });
  }
  decode<T extends Header>(row: StateOp): T {
    if (typeof row.value !== "string") throw new Error("Invalid turn header");
    return JSON.parse(row.value, (_key, ref: Link) => {
      if (typeof ref?.$toolResult !== "string") return ref;
      const value = this.store.read("tool_results", ref.$toolResult);
      if (!value?.value || value.scope !== row.scope)
        throw new Error("Missing durable tool result");
      let result = this.loaded.get(value);
      if (!result && typeof value.value === "string") {
        result = immutableEvidence(JSON.parse(value.value) as TurnEvidence);
        this.loaded.set(value, result);
      }
      if (result) {
        this.links.set(result, { ref, row: value });
        return result;
      }
      const pending: Record<string, unknown> = {
        tool_call_id: ref.tool_call_id,
      };
      for (const field of ref.fields) {
        if (field === "tool_call_id") continue;
        Object.defineProperty(pending, field, {
          enumerable: true,
          get: () => {
            const loaded = this.loaded.get(value);
            if (!loaded)
              throw new Error(
                "Materialize the recorded turn before reading its tool results",
              );
            return Reflect.get(loaded, field);
          },
        });
      }
      Object.freeze(pending);
      this.links.set(pending, { ref, row: value });
      return pending;
    });
  }
  remember(
    ops: Map<string, StateOp>,
    results: ReadonlyMap<string, TurnEvidence>,
  ): void {
    for (const key of ops.keys()) {
      const row = this.store.read("tool_results", key);
      if (!row) continue;
      const result = results.get(key);
      if (result) this.loaded.set(row, result);
      else this.registerCold(row);
    }
  }
}
