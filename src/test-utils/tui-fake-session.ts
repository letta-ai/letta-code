import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import { TerminalRowLifecycle } from "@/cli/app/terminal-row-lifecycle";
import type { Approval, Snapshot } from "@/cli/app/terminal-snapshot";
import type { TuiSession } from "@/tui/session-port";

export function fakeSnapshot(patch: Partial<Snapshot> = {}): Snapshot {
  return {
    rows: [],
    notices: [],
    turnActive: false,
    turnBytes: 0,
    committed: 0,
    epoch: 0,
    queue: [],
    approvals: [],
    status: "online",
    agentId: "agent-test",
    agentName: "Test Agent",
    model: "provider/model",
    ...patch,
  };
}

export class FakeTuiSession implements TuiSession {
  state: Snapshot;
  rowLifecycle = new TerminalRowLifecycle();
  readonly approvedArguments = new Map<string, Record<string, unknown>>();
  readonly sent: string[] = [];
  readonly decisions: { request: Approval; response: unknown }[] = [];
  readonly answers: unknown[] = [];
  readonly calls: string[] = [];
  sendError?: string;
  queued?: string;
  conversationId = "default";
  modelDisplayName: string | undefined = "Test Model";
  private listeners = new Set<() => void>();

  constructor(patch: Partial<Snapshot> = {}) {
    this.state = fakeSnapshot(patch);
  }

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  update(patch: Partial<Snapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  setRows(rows: TranscriptRow[], settled = true): void {
    for (const row of rows)
      if (settled) this.rowLifecycle.finished.add(row.key);
    this.update({ rows, committed: settled ? rows.length : 0 });
  }

  approval(
    name: string,
    input: Record<string, unknown>,
    context?: Approval["context"],
  ): Approval {
    return { name, input, context, resolve: () => {} };
  }

  async connect() {
    this.calls.push("connect");
  }

  close() {
    this.calls.push("close");
  }

  async changeHooks() {}

  setStatuslineWidth() {}

  async send(text: string) {
    this.sent.push(text);
    if (this.sendError) this.update({ error: this.sendError });
  }

  decide(request: Approval, response: Parameters<TuiSession["decide"]>[1]) {
    const [first, ...rest] = this.state.approvals;
    if (first !== request) return;
    this.decisions.push({ request, response });
    this.update({ approvals: rest });
  }

  async answer(question: unknown, answers?: Record<string, string>) {
    this.answers.push({ question, answers });
    this.update({ question: undefined });
  }

  async interrupt() {
    this.calls.push("interrupt");
  }

  async selectModel(selection?: unknown) {
    this.calls.push(`selectModel:${JSON.stringify(selection ?? null)}`);
    this.update({ picker: undefined });
  }

  select(key: string) {
    this.calls.push(`select:${key}`);
    this.update({ picker: undefined });
  }

  closePicker() {
    this.update({ picker: undefined });
  }

  closeDialog() {
    this.update({ dialog: undefined });
  }

  async changeProvider(change: unknown) {
    this.calls.push(`provider:${JSON.stringify(change)}`);
  }

  openSearchResult(result: { conversation_id: string | null }) {
    this.calls.push(`open:${result.conversation_id}`);
    this.update({ dialog: undefined });
  }

  closeHelp() {
    this.update({ help: undefined });
  }

  closeLogin() {
    this.update({ login: false });
  }

  closeSkills() {
    this.update({ skills: undefined });
  }

  closeMemory() {
    this.update({ memory: undefined });
  }

  async toggleSkill(path: string) {
    this.calls.push(`toggleSkill:${path}`);
  }

  refreshModelPicker = async () => {
    this.calls.push("refreshModelPicker");
  };

  listAgents: TuiSession["listAgents"] = async () => ({
    agents: [],
    nextCursor: null,
  });

  listAgentCollection = async () => ({ agents: [], nextCursor: null });

  createPickerAgent = async (name: string) => {
    this.calls.push(`create:${name}`);
  };

  deletePickerAgent = async (id: string) => {
    this.calls.push(`delete:${id}`);
  };

  unpinPickerAgent = async (id: string) => {
    this.calls.push(`unpin:${id}`);
  };

  conversations = {
    listConversationMessages: async () => [],
    listAgentMessages: async () => [],
    listConversations: async () => [],
  } as TuiSession["conversations"];

  get queuedInput() {
    const queued = this.queued;
    return queued === undefined
      ? undefined
      : ({ item: { id: "queued" }, restore: () => queued } as NonNullable<
          TuiSession["queuedInput"]
        >);
  }

  async recallQueued() {
    const text = this.queued ?? "";
    this.queued = undefined;
    return text;
  }

  async searchFiles(_query: string): Promise<string[]> {
    return [];
  }

  async setPermissionMode(mode: string) {
    this.calls.push(`permission:${mode}`);
    return true;
  }
}
