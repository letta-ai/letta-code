import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import type { RecoveryLineageSidecar } from "@/websocket/listener/recovery-lineage-sidecar";
import {
  JournalTurnValues,
  type TurnEvidence,
} from "@/websocket/listener/state/journal-turn-values";
import type { StateOp } from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type {
  PersistedTurnFinished,
  PersistedTurnFinishedRecord,
  TerminalRowStore,
  TurnRowStore,
  TurnRows,
} from "@/websocket/listener/state/turn-rows";
import {
  journalTurnScope,
  parseJournalTurnScope,
} from "@/websocket/listener/state/turn-scope";

const journals = new WeakMap<ListenerStateStore, JournalTurnStore>();
const directories = new Map<string, JournalTurnStore>();
type TurnScope = Pick<InterruptedTurnRecord, "agentId" | "conversationId">;

function scopeForTurn(key: string): TurnScope[] {
  const scope = parseJournalTurnScope(key);
  return scope?.agentId
    ? [{ agentId: scope.agentId, conversationId: scope.conversationId }]
    : [];
}
export function journalTurns(state: ListenerStateStore): JournalTurnStore {
  let journal = journals.get(state);
  if (!journal) {
    journal = new JournalTurnStore(state);
    journals.set(state, journal);
  }
  return journal;
}
export function bindTurnJournal(
  state: ListenerStateStore,
  ...paths: string[]
): () => void {
  const journal = journalTurns(state);
  for (const path of paths) directories.set(path, journal);
  return () => {
    for (const path of paths)
      if (directories.get(path) === journal) directories.delete(path);
  };
}
export function turnJournalAt(directory: string): JournalTurnStore | undefined {
  return directories.get(directory);
}
export class JournalTurnStore {
  readonly values: JournalTurnValues;
  readonly turns: TurnRowStore;
  readonly terminals: TerminalRowStore;
  constructor(readonly state: ListenerStateStore) {
    this.values = new JournalTurnValues(state);
    this.turns = {
      prepare: () => this.state.assertReadable(),
      reader: (agent, conversation) =>
        this.reader(journalTurnScope(agent, conversation)),
      transact: (agent, conversation, rule) => {
        const change = this.plan(journalTurnScope(agent, conversation), rule);
        if (change.ops.length) {
          state.apply(change.revision, change.ops);
          change.installed();
        }
        return change.result;
      },
      mains: () => this.mains(),
      sidecars: () => this.sidecars(),
    };
    this.terminals = {
      reader: (agentId, conversationId) => ({
        get: () => this.readTerminals(agentId, conversationId),
      }),
      transact: (agentId, conversationId, rule, companion) => {
        const scope = journalTurnScope(agentId, conversationId);
        const revision = state.revision;
        const prior = [...state.scope("terminals", scope)];
        let record = this.readTerminals(agentId, conversationId);
        let changed = false;
        const result = rule({
          get: () => record,
          set: (next) => {
            record = next;
            changed = true;
          },
          clear: () => {
            record = null;
            changed = true;
          },
        });
        if (changed) {
          const retained = new Set<string>();
          const ops: StateOp[] = [...(companion?.ops ?? [])];
          for (const terminal of record?.terminals ?? []) {
            const key = JSON.stringify([scope, terminal.id]);
            retained.add(key);
            const value = JSON.stringify(terminal);
            if (state.read("terminals", key)?.value !== value)
              ops.push({ table: "terminals", key, scope, value });
          }
          for (const row of prior)
            if (!retained.has(row.key)) ops.push({ ...row, value: null });
          if (ops.length) {
            state.apply(revision, ops);
            companion?.installed?.();
          }
        }
        return result;
      },
    };
  }
  scopes(): TurnScope[] {
    const scopes: TurnScope[] = [];
    for (const row of this.state.rows("turns"))
      scopes.push(...scopeForTurn(row.key));
    return scopes;
  }
  mains(scope?: string) {
    const records: InterruptedTurnRecord[] = [];
    const unreadableScopes: Array<{ agentId: string; conversationId: string }> =
      [];
    for (const row of scope
      ? this.state.scope("turns", scope)
      : this.state.rows("turns")) {
      try {
        records.push(this.values.decode<InterruptedTurnRecord>(row));
      } catch {
        unreadableScopes.push(...scopeForTurn(row.scope));
      }
    }
    return { records, unreadableScopes };
  }
  sidecars(
    scope?: string,
    unreadable?: Array<
      Pick<InterruptedTurnRecord, "agentId" | "conversationId">
    >,
  ) {
    const rows = scope
      ? this.state.scope("lineages", scope)
      : this.state.rows("lineages");
    const result: RecoveryLineageSidecar[] = [];
    for (const row of rows) {
      try {
        result.push(this.values.decode<RecoveryLineageSidecar>(row));
      } catch (error) {
        if (!unreadable) throw error;
        unreadable.push(...scopeForTurn(row.scope));
      }
    }
    return result;
  }
  materialize(scope: string) {
    return this.values.materialize(scope);
  }
  private readTerminals(
    agentId: string | null,
    conversationId: string,
  ): PersistedTurnFinishedRecord | null {
    const terminals: PersistedTurnFinished[] = [];
    for (const row of this.state.scope(
      "terminals",
      journalTurnScope(agentId, conversationId),
    )) {
      if (typeof row.value !== "string")
        throw new Error("Invalid journal terminal");
      terminals.push(JSON.parse(row.value));
    }
    return terminals.length ? { agentId, conversationId, terminals } : null;
  }
  private reader(scope: string) {
    const main = () => {
      const row = this.state.read("turns", scope);
      return row?.value ? this.values.decode<InterruptedTurnRecord>(row) : null;
    };
    return {
      main,
      mainOrThrow: main,
      mainExists: () => !!this.state.read("turns", scope)?.value,
      sidecar: (agent: string, conversation: string, id: string) => {
        const key = JSON.stringify([journalTurnScope(agent, conversation), id]);
        const row = this.state.read("lineages", key);
        return row?.value
          ? this.values.decode<RecoveryLineageSidecar>(row)
          : null;
      },
    };
  }
  plan<T>(scope: string, rule: (rows: TurnRows) => T) {
    const revision = this.state.revision;
    const results = new Map<string, StateOp>();
    const snapshots = new Map<string, TurnEvidence>();
    const headers = new Map<string, StateOp>();
    const put = (op: StateOp) => {
      headers.set(JSON.stringify([op.table, op.key]), op);
    };
    const reader = this.reader(scope);
    let main: InterruptedTurnRecord | null | undefined;
    const sidecars = new Map<string, RecoveryLineageSidecar | null>();
    const readMain = () => (main === undefined ? reader.main() : main);
    const result = rule({
      main: readMain,
      mainOrThrow: readMain,
      mainExists: () =>
        main === undefined ? reader.mainExists() : main !== null,
      sidecar: (agent, conversation, id) =>
        sidecars.has(id)
          ? (sidecars.get(id) ?? null)
          : reader.sidecar(agent, conversation, id),
      putMain: (record) => {
        main = record;
        put({
          table: "turns",
          key: scope,
          scope,
          value: this.values.encode(
            record,
            scope,
            record.recoveryClaimCompletion?.independentSuccessor
              ? null
              : (record.recoveryClaimCompletion?.lineageId ?? null),
            results,
            snapshots,
          ),
        });
      },
      removeMain: () => {
        main = null;
        put({ table: "turns", key: scope, scope, value: null });
      },
      putSidecar: (sidecar) => {
        sidecars.set(sidecar.lineageId, sidecar);
        put({
          table: "lineages",
          key: JSON.stringify([scope, sidecar.lineageId]),
          scope,
          value: this.values.encode(
            sidecar,
            scope,
            sidecar.lineageId,
            results,
            snapshots,
          ),
        });
      },
      removeSidecar: (sidecar) => {
        sidecars.set(sidecar.lineageId, null);
        put({
          table: "lineages",
          key: JSON.stringify([scope, sidecar.lineageId]),
          scope,
          value: null,
        });
      },
    });
    if (headers.size) {
      const retained = new Set<string>();
      const visit = (row: StateOp) => {
        if (typeof row.value === "string")
          JSON.parse(row.value, (_key, value) => {
            if (typeof value?.$toolResult === "string")
              retained.add(value.$toolResult);
            return value;
          });
      };
      for (const table of ["turns", "lineages"]) {
        for (const row of this.state.scope(table, scope))
          if (!headers.has(JSON.stringify([table, row.key]))) visit(row);
      }
      for (const row of headers.values()) visit(row);
      for (const key of results.keys())
        if (!retained.has(key)) results.delete(key);
      for (const row of this.state.scope("tool_results", scope))
        if (!retained.has(row.key))
          results.set(row.key, { ...row, value: null });
    }
    return {
      revision,
      result,
      ops: [...results.values(), ...headers.values()],
      installed: () => this.values.remember(results, snapshots),
    };
  }
}
