import {
  type CanUseToolCallback,
  type CanUseToolResponse,
  createTranscriptAccumulator,
  type LettaAgentClient,
  type LettaCodeModelEntry,
  type LettaCodeSession,
  type ListMessagesResult,
  type MessageContentItem,
  type SessionDeviceStatus,
  type TranscriptRow,
} from "@letta-ai/letta-agent-sdk";
import { isLocalAgentId } from "@/agent/agent-id";
import { getModelDisplayName } from "@/agent/model";
import {
  type AskUserQuestionReceipt,
  prepareAskUserQuestionNotif,
} from "@/ask-user-question";
import { INTERRUPT_MESSAGE } from "@/cli/app/constants";
import {
  historyMessageKey,
  loadTerminalHistory,
  splitParallelToolMessages,
} from "@/cli/app/history-tool-messages";
import { queuedDraft } from "@/cli/app/queued-draft";
import { sessionConversations } from "@/cli/app/session-conversations";
import { SessionModelCatalog } from "@/cli/app/session-model-catalog";
import {
  applySessionModelSelection,
  modelLabelWithoutEffort,
  pendingModelSelection,
  type SessionModelSelection,
} from "@/cli/app/session-model-selection";
import { sessionSubagents } from "@/cli/app/session-subagents";
import {
  isSessionSkillCommand,
  projectAvailableSkills,
  renameTerminalTarget,
  resolveResumeTarget,
  targetPickerKind,
  terminalStatusCommand,
} from "@/cli/app/terminal-commands";
import {
  projectTranscript,
  streamActivity,
  TerminalRowLifecycle,
} from "@/cli/app/terminal-row-lifecycle";
import type { Approval, Skill, Snapshot } from "@/cli/app/terminal-snapshot";
import { createSubagentGroupItem } from "@/cli/helpers/subagent-aggregation";
import type { PermissionMode } from "@/permissions/mode";
import type {
  PickerCollection,
  PickerPageResponse,
} from "@/types/agent-picker";
import type { MemoryFileEntry } from "@/types/protocol_v2";
import { isRecord } from "@/utils/type-guards";
import { listPickerAgents } from "./session-agent-picker";

const PICKER_AGENT_TAGS = ["origin:letta-code", "git-memory-enabled"];

export class TerminalSession {
  private pendingAnswers = new Set<string>();
  private echoes = new Map<string, { anchor?: string; text: string }>();
  private historyMessages = new Map<
    string,
    ListMessagesResult["messages"][number]
  >();
  readonly approvedArguments = new Map<string, Record<string, unknown>>();
  rowLifecycle = new TerminalRowLifecycle();
  private transcript = createTranscriptAccumulator();
  private listeners = new Set<() => void>();
  private unsubscribeDevice?: () => void;
  private eventSeq = new Map<string, number>();
  private target?: string;
  private session?: LettaCodeSession;
  private modelCatalog?: SessionModelCatalog;
  private modelUpdate?: LettaCodeSession;
  private turnTokens?: number;
  private state: Snapshot = {
    rows: [],
    notices: [],
    turnActive: false,
    turnBytes: 0,
    committed: 0,
    epoch: 0,
    queue: [],
    approvals: [],
    status: "connecting",
  };

  constructor(
    private readonly open: (
      approve: CanUseToolCallback,
      target?: string,
    ) => LettaCodeSession,
    private readonly management?: Pick<
      LettaAgentClient,
      "agents" | "conversations"
    >,
    private readonly logout?: () => Promise<string>,
    private readonly catalog?: LettaCodeModelEntry[],
    private readonly initialPermissionMode?: () => PermissionMode,
  ) {}

  get modelDisplayName() {
    const model = this.state.model;
    if (!model) return undefined;
    return modelLabelWithoutEffort(
      this.state.modelEntry?.label ??
        getModelDisplayName(model) ??
        this.catalog?.find(
          (entry) => entry.handle === model || entry.id === model,
        )?.label ??
        model,
    );
  }

  readonly conversations = sessionConversations(() => {
    if (!this.session) throw new Error("Session disconnected");
    return this.session;
  });
  get conversationId() {
    return this.session?.conversationId ?? "default";
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    if (!this.state.turnActive) this.state.executionPhase = undefined;
    for (const notify of this.listeners) notify();
  }

  private project(rows: readonly TranscriptRow[], settled = false) {
    this.update(
      projectTranscript(
        rows,
        settled,
        this.state,
        this.rowLifecycle,
        this.echoes,
        this.pendingAnswers,
        this.approvedArguments,
      ),
    );
  }

  private fail(error: unknown) {
    this.update({
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private rebase(page: ListMessagesResult, prepend = false) {
    const existing = prepend ? [...this.historyMessages] : [];
    if (prepend) this.historyMessages.clear();
    const chronological = [...page.messages].reverse();
    for (const message of splitParallelToolMessages(chronological)) {
      const key = historyMessageKey(message);
      this.historyMessages.delete(key);
      this.historyMessages.set(key, message);
    }
    for (const [key, message] of existing)
      this.historyMessages.set(key, message);
    const history = [...this.historyMessages.values()];
    const rows = this.transcript.rebase(history, { order: "asc" });
    this.project(rows, true);
  }

  async connect(keepPicker = false) {
    this.close(keepPicker);
    this.update({
      status: "connecting",
      error: undefined,
      modelEntry: undefined,
      modelConfiguration: undefined,
      modelEffort: undefined,
      modelHasDistinctMaxTier: undefined,
      lastTurnTokens: undefined,
    });
    const session = this.open(
      (name, input, context) =>
        new Promise((resolve) => {
          if (session !== this.session)
            return resolve({ behavior: "deny", message: "Disconnected" });
          if (context?.toolCallId)
            this.approvedArguments.set(context.toolCallId, input);
          this.update({
            approvals: [
              ...this.state.approvals,
              { name, input, context, resolve },
            ],
          });
        }),
      this.target,
    );
    this.session = session;
    try {
      const ready = await session.ready();
      if (this.session !== session) return;
      this.modelCatalog = new SessionModelCatalog(
        session,
        () => (this.session === session ? this.state : undefined),
        (patch) => this.update(patch),
      );
      this.modelCatalog.prefetch(ready, this.management);
      const receiveDevice = (device: SessionDeviceStatus) => {
        if (session === this.session)
          this.update({
            device,
            ...(device.isProcessing && !this.state.turnActive
              ? { turnActive: true, turnBytes: 0 }
              : {}),
          });
      };
      this.unsubscribeDevice = session.onDeviceStatus(receiveDevice);
      if (this.initialPermissionMode) {
        const permissionMode = this.initialPermissionMode();
        await session.changeDeviceState({ permissionMode });
        const device = await session.getDeviceStatus();
        if (this.session !== session) return;
        if (device.permissionMode !== permissionMode)
          throw new Error(
            `Device did not confirm permission mode ${permissionMode} (reported ${device.permissionMode}).`,
          );
        receiveDevice(device);
      } else {
        void session
          .getDeviceStatus()
          .then(receiveDevice)
          .catch((error) => {
            if (session === this.session) this.fail(error);
          });
      }
      const page = await loadTerminalHistory(session);
      if (this.session !== session) return;
      this.rebase(page);
      this.update({
        status: "online",
        resumedHistory: page.messages.length > 0,
        model: ready.model ?? undefined,
        agentId: ready.agentId,
      });
      void session.recoverPendingApprovals().catch((error) => {
        if (session === this.session) this.fail(error);
      });
      while (session === this.session) {
        let received = false;
        for await (const message of session.stream()) {
          if (session !== this.session) return;
          received = true;
          if (message.type === "queue_update")
            this.update({ queue: message.queue });
          else if (message.type === "loop_status") {
            if (
              message.status === "WAITING_ON_INPUT" &&
              this.state.activity === "Interrupt requested"
            )
              this.update({
                turnActive: false,
                activity: undefined,
                turnBytes: 0,
              });
            else if (message.activeRunIds.length)
              this.update({ turnActive: true });
          } else if (
            message.type === "stream_event" &&
            message.event.message_type === "usage_statistics" &&
            typeof message.event.total_tokens === "number"
          )
            this.turnTokens =
              (this.turnTokens ?? 0) + message.event.total_tokens;
          else if (message.type === "error") this.fail(message.message);
          else if (message.type === "result") {
            this.project(this.transcript.rows(), true);
            const interrupted =
              message.stopReason === "interrupted" ||
              message.stopReason === "cancelled";
            if (interrupted) this.notice({ text: INTERRUPT_MESSAGE });
            this.update({
              activity: undefined,
              turnActive: false,
              turnBytes: 0,
              ...(this.turnTokens !== undefined && {
                lastTurnTokens: this.turnTokens,
              }),
            });
            this.turnTokens = undefined;
            try {
              const page = await loadTerminalHistory(session);
              if (session !== this.session) return;
              this.rebase(page);
            } catch (error) {
              if (session === this.session) this.fail(error);
            }
          } else {
            const previous = this.transcript.rows();
            const after = this.transcript.apply(message);
            if (
              message.type === "tool_result" &&
              previous !== after &&
              !previous.some(
                (row) =>
                  row.kind === "tool_call" &&
                  row.toolCallId === message.toolCallId &&
                  row.status === "complete",
              )
            )
              this.update({ turnBytes: 0 });
            if (previous !== after) {
              const activity = streamActivity(message, this.state.turnBytes);
              if (activity) this.update(activity);
            }
            this.project(after);
          }
        }
        if (!received) throw new Error("Connection closed");
      }
    } catch (error) {
      if (session === this.session) {
        this.close();
        this.fail(error);
      }
    }
  }

  decide(request: Approval, response: CanUseToolResponse) {
    const [first, ...rest] = this.state.approvals;
    if (first !== request) return;
    this.update({ approvals: rest });
    first.resolve(response);
  }

  private notice(notice: Omit<Snapshot["notices"][number], "id" | "index">) {
    const { committed: index, notices } = this.state;
    this.update({
      notices: [...notices, { id: crypto.randomUUID(), index, ...notice }],
    });
  }

  private switchTarget(target: string, keepPicker = false) {
    this.approvedArguments.clear();
    this.rowLifecycle = new TerminalRowLifecycle();
    this.eventSeq.clear();
    this.target = target;
    this.pendingAnswers.clear();
    this.echoes.clear();
    this.historyMessages.clear();
    this.transcript = createTranscriptAccumulator();
    this.update({
      rows: [],
      committed: 0,
      epoch: this.state.epoch + 1,
      notices: [],
      ...(keepPicker ? {} : { picker: undefined }),
      skills: undefined,
      commandOutput: undefined,
      model: undefined,
      agentName: undefined,
      agentId: undefined,
      tokens: undefined,
      subagents: undefined,
    });
    void this.connect(keepPicker);
  }

  async answer(
    question: AskUserQuestionReceipt,
    answers?: Record<string, string>,
  ) {
    const session = this.session;
    if (
      !session ||
      this.state.question?.toolCallId !== question.toolCallId ||
      this.pendingAnswers.has(question.toolCallId)
    )
      return;
    const text = prepareAskUserQuestionNotif({
      ...question,
      type: "ask_user_question_response",
      status: answers ? "answered" : "dismissed",
      answers,
    });
    this.pendingAnswers.add(question.toolCallId);
    this.project(this.transcript.rows());
    try {
      await session.send(text, { otid: crypto.randomUUID() });
    } catch (error) {
      if (session === this.session) {
        this.pendingAnswers.delete(question.toolCallId);
        this.project(this.transcript.rows());
        this.fail(error);
      }
    }
  }

  closeHelp() {
    this.update({ help: undefined });
  }

  closeLogin() {
    this.update({ login: false });
  }

  closePicker() {
    this.update({ picker: undefined });
  }

  select(key: string) {
    if (
      !this.session ||
      !this.state.picker ||
      this.state.picker.kind === "model"
    )
      return;
    this.switchTarget(
      key === "default" && this.session.agentId ? this.session.agentId : key,
    );
  }

  async selectModel(selection?: SessionModelSelection | string) {
    const session = this.session;
    const catalog = this.modelCatalog;
    if (!session || !catalog || this.modelUpdate === session) return;
    this.modelUpdate = session;
    this.update(pendingModelSelection(selection));
    try {
      const patch = await applySessionModelSelection(
        session,
        selection,
        this.state,
        catalog.load,
      );
      if (session === this.session)
        this.update(patch ?? { commandOutput: undefined });
    } catch (error) {
      if (session === this.session)
        this.update({
          commandOutput: undefined,
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (this.modelUpdate === session) this.modelUpdate = undefined;
    }
  }

  deletePickerAgent = async (id: string) => {
    if (!this.management) throw new Error("Session management unavailable");
    await this.management.agents.delete(id);
  };
  unpinPickerAgent = async (id: string) => {
    if (!this.session) throw new Error("App server disconnected");
    const result = await this.session.sendCommand(
      { type: "agent_picker_unpin", agent_id: id },
      { responseType: "agent_picker_unpin_response", timeoutMs: 5000 },
    );
    if (!result.success)
      throw new Error(String(result.error ?? "Could not unpin agent"));
  };
  listAgentCollection = async (
    collection: PickerCollection,
    after?: string | null,
    query?: string,
  ) => {
    const session = this.session;
    if (!session) throw new Error("App server disconnected");
    const result = await session.sendCommand<PickerPageResponse>(
      {
        type: "agent_picker_page",
        collection,
        after: after ?? undefined,
        query,
      },
      { responseType: "agent_picker_page_response", timeoutMs: 5000 },
    );
    if (!result.success)
      throw new Error(result.error ?? "Agent listing unavailable");
    return {
      agents: result.agents ?? [],
      nextCursor: result.nextCursor ?? null,
    };
  };
  createPickerAgent = async (name: string, mode: "local" | "api") => {
    const session = this.session;
    if (!session || !this.management) return;
    try {
      if (
        session.agentId &&
        (mode === "local") !== isLocalAgentId(session.agentId)
      )
        throw new Error("Select the backend connected to this app server.");
      const result = await session.sendCommand(
        {
          type: "agent_create",
          body: { name, tags: PICKER_AGENT_TAGS, model: this.state.model },
        },
        { responseType: "agent_create_response" },
      );
      if (
        !result.success ||
        !isRecord(result.agent) ||
        typeof result.agent.id !== "string"
      )
        throw new Error(String(result.error ?? "Agent creation failed"));
      if (this.session === session) this.switchTarget(result.agent.id);
    } catch (error) {
      if (this.session === session) {
        this.closePicker();
        this.fail(error);
      }
    }
  };
  listAgents = (after?: string | null, query?: string) =>
    listPickerAgents(this.management, after, query);

  refreshModelPicker = async () => {
    await this.modelCatalog?.load(true);
  };

  receiveRuntimeEvent(event: Record<string, unknown>) {
    const session = this.session;
    if (event.type === "skills_updated" && this.state.skills)
      void this.send("/skills");
    const { type, runtime: scope } = event;
    if (
      !session ||
      !isRecord(scope) ||
      scope.conversation_id !== session.conversationId ||
      scope.agent_id !== session.agentId ||
      typeof event.event_seq !== "number"
    )
      return;
    if (
      type !== "update_subagent_state" &&
      type !== "turn_finished" &&
      type !== "update_queue" &&
      type !== "memory_sync_warning"
    )
      return;
    if (event.event_seq <= (this.eventSeq.get(type) ?? -1)) return;
    this.eventSeq.set(type, event.event_seq);
    if (type === "memory_sync_warning" && typeof event.message === "string")
      this.notice({ text: event.message, level: "warning" });
    if (type === "update_queue" && Array.isArray(event.queue))
      this.update({
        pausedQueueIds: event.queue.flatMap((item) =>
          isRecord(item) && item.paused === true && typeof item.id === "string"
            ? [item.id]
            : [],
        ),
      });
    if (type === "update_subagent_state" && Array.isArray(event.subagents)) {
      const completedIds = new Set(
        this.state.notices.flatMap(
          (notice) => notice.group?.agents.map((agent) => agent.id) ?? [],
        ),
      );
      const agents = sessionSubagents(event.subagents).filter(
        (agent) => !completedIds.has(agent.id),
      );
      if (
        agents.length &&
        agents.every(
          (agent) => agent.status === "completed" || agent.status === "error",
        )
      ) {
        const group = createSubagentGroupItem(agents);
        this.update({
          subagents: [],
          notices: [
            ...this.state.notices,
            {
              id: group.id,
              group,
              toolCallIds: agents.flatMap((agent) =>
                agent.toolCallId ? [agent.toolCallId] : [],
              ),
              text: "",
              index: this.state.committed,
            },
          ],
        });
      } else this.update({ subagents: agents });
    }
    if (
      type === "turn_finished" &&
      isRecord(event.usage) &&
      typeof event.usage.total_tokens === "number"
    )
      this.update({ tokens: event.usage.total_tokens });
  }

  closeSkills() {
    this.update({ skills: undefined });
  }

  async toggleSkill(path: string) {
    const session = this.session;
    const skill = this.state.skills?.find((item) => item.path === path);
    if (!session || !skill || skill.fixed) return;
    try {
      const command = skill.enabled
        ? { type: "skill_disable", name: skill.name }
        : { type: "skill_enable", skill_path: skill.path };
      const result = await session.sendCommand(command, {
        responseType: command.type + "_response",
      });
      if (session !== this.session || !this.state.skills) return;
      if (!result.success) throw new Error(String(result.error));
      this.update({
        skills: [
          ...this.state.skills.filter((item) => item.path !== path),
          { ...skill, enabled: !skill.enabled },
        ],
      });
      await this.send("/skills");
    } catch (error) {
      if (session === this.session) this.fail(error);
    }
  }

  get queuedInput() {
    const item = this.state.queue.findLast((entry) => entry.source === "user");
    if (!item) return undefined;
    const restore = queuedDraft(item.content);
    return restore ? { item, restore } : undefined;
  }
  private recalling?: string;
  async recallQueued() {
    const session = this.session;
    const queued = this.queuedInput;
    if (!session || !queued || this.recalling) return "";
    const { item, restore } = queued;
    this.recalling = item.id;
    try {
      const result = await session.removeQueuedMessage(item.id);
      if (!result.removed || session !== this.session) return "";
      this.update({
        queue: this.state.queue.filter((entry) => entry.id !== item.id),
      });
      return restore();
    } catch (error) {
      if (session === this.session) this.fail(error);
      return "";
    } finally {
      this.recalling = undefined;
    }
  }

  async searchFiles(query: string) {
    const session = this.session;
    if (!session) return [];
    const result = await session.sendCommand<{
      type: "search_files_response";
      files: { path: string }[];
      success: boolean;
    }>(
      {
        type: "search_files",
        query,
        max_results: 30,
        cwd: this.state.device?.workingDirectory ?? undefined,
      },
      { responseType: "search_files_response" },
    );
    return session === this.session && result.success
      ? result.files.map((file) => file.path)
      : [];
  }

  async send(text: string, content?: MessageContentItem[]) {
    const session = this.session;
    const kind = targetPickerKind(text);
    if (kind && this.state.status !== "offline")
      return this.update({ picker: { kind } });
    if (!session || this.state.status !== "online") return;
    const otid = crypto.randomUUID();
    try {
      const modelCommand = /^\s*\/model(?:\s+(.+?))?\s*$/i.exec(text);
      if (modelCommand) {
        if (modelCommand[1]) await this.selectModel(modelCommand[1]);
        else this.modelCatalog?.open();
        return;
      }
      const status = terminalStatusCommand(text, this.state);
      if (status)
        return this.update({ commandOutput: status, error: undefined });
      if (text === "/skills") {
        const status = await session.getDeviceStatus();
        if (session !== this.session) return;
        if (
          Array.isArray(status.raw?.supported_commands) &&
          !status.raw.supported_commands.includes("skills")
        ) {
          this.update({
            skills: projectAvailableSkills(
              status.raw.current_available_skills,
              this.state.skills,
            ),
          });
          return;
        }
        const result = await session.sendCommand(
          {
            type: "execute_command",
            command_id: "skills",
            runtime: {
              agent_id: session.agentId,
              conversation_id: session.conversationId,
            },
          },
          { responseType: "execute_command_response" },
        );
        if (session !== this.session) return;
        if (!result.success) throw new Error(String(result.output));
        const entries: Skill[] = JSON.parse(String(result.output));
        const retained =
          this.state.skills?.filter(
            (old) =>
              !old.enabled && !entries.some((skill) => skill.path === old.path),
          ) ?? [];
        this.update({ skills: [...entries, ...retained], error: undefined });
        return;
      }
      const [, id, args] =
        /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text) ?? [];
      if (id === "rename") {
        const patch = await renameTerminalTarget(
          session,
          this.management,
          args,
        );
        if (session === this.session) this.update(patch);
        return;
      }
      if (id === "resume" && args) {
        const target = await resolveResumeTarget(
          session,
          this.management,
          args,
        );
        if (session === this.session) this.switchTarget(target);
        return;
      }
      if (text === "/login" || text === "/logout") {
        if (!this.logout) {
          this.update({
            commandOutput:
              "Open an interactive letta terminal on the app-server host and run " +
              text +
              " there.",
          });
          return;
        }
        if (text === "/login") {
          this.update(
            session.agentId && isLocalAgentId(session.agentId)
              ? {
                  commandOutput:
                    "Restart with letta --backend cloud to sign in with Letta.",
                }
              : { login: true },
          );
          return;
        }
        if (this.state.turnActive || this.state.approvals.length)
          throw new Error("Finish the current turn before signing out.");
        const local = session.agentId && isLocalAgentId(session.agentId);
        const output = await this.logout();
        if (session === this.session)
          this.update(
            local ? { commandOutput: output } : { exitMessage: output },
          );
        return;
      }
      if (text === "/connect" || text === "/mcp") {
        this.update({
          commandOutput:
            "Run letta " +
            text.slice(1) +
            " --help on the computer running the app server.",
        });
        return;
      }
      if (text === "/history") {
        const oldest = this.historyMessages.values().next().value?.id;
        const page = await loadTerminalHistory(session, oldest);
        if (session !== this.session) return;
        this.rebase(page, true);
        this.update({
          commandOutput: page.messages.length
            ? undefined
            : "Beginning of conversation",
        });
        return;
      }
      if (text === "/new" || text === "/clear") {
        if (!session.agentId || !this.management)
          throw new Error("Select an agent first");
        const originalPicker = this.state.picker;
        const conversation = await this.management.conversations.create({
          agentId: session.agentId,
        });
        if (this.session === session)
          this.switchTarget(
            conversation.id,
            this.state.picker !== originalPicker,
          );
        return;
      }
      if (text === "/help") {
        this.update({ help: true });
        return;
      }
      if (text.startsWith("/queue remove ")) {
        const index = Number(text.slice(14)) - 1;
        const item = this.state.queue[index];
        if (!item) throw new Error("Choose a displayed queue number");
        const result = await session.removeQueuedMessage(item.id);
        if (session === this.session && !result.removed)
          this.update({ commandOutput: "Message already left the queue" });
        return;
      }
      if (text === "/queue resume") {
        const result = await session.sendCommand(
          {
            type: "resume_queue",
            runtime: {
              agent_id: session.agentId,
              conversation_id: session.conversationId,
            },
          },
          { responseType: "resume_queue_response" },
        );
        if (session !== this.session) return;
        if (!result.success) throw new Error(String(result.error));
        this.update({ activity: `Resumed ${result.resumed} queued` });
        return;
      }
      if (text.startsWith("/memory ")) {
        const path = text.slice(8).trim();
        const result = await session.sendCommand(
          {
            type: "read_memory_file",
            agent_id: session.agentId,
            path,
            encoding: "utf8",
          },
          { responseType: "read_memory_file_response" },
        );
        if (session !== this.session) return;
        if (!result.success) throw new Error(String(result.error));
        this.update({ commandOutput: `${path}\n${result.content ?? ""}` });
        return;
      }
      if (text === "/memory") {
        if (!session.agentId) throw new Error("Memory requires an agent");
        this.update({ commandOutput: "Opening memory viewer..." });
        const entries: MemoryFileEntry[] = [];
        const result = await session.sendCommand(
          {
            type: "list_memory",
            include_frontmatter: true,
            agent_id: session.agentId,
          },
          {
            predicate: (message) => {
              if (message.type !== "list_memory_response") return false;
              if (Array.isArray(message.entries))
                for (const entry of message.entries) entries.push(entry);
              return message.done === true || message.success === false;
            },
          },
        );
        if (session !== this.session) return;
        if (result.success === false) throw new Error(String(result.error));

        this.update({
          epoch: this.state.epoch + 1,
          memory: {
            agentId: session.agentId,
            conversationId: session.conversationId ?? undefined,
            entries,
          },
          commandOutput: undefined,
        });
        return;
      }
      if (id && !isSessionSkillCommand(id, this.state.device?.raw)) {
        if (["reflection", "clear-messages", "set-max-context"].includes(id))
          throw new Error(`Unknown command: ${id}`);
        const result = await session.sendCommand(
          {
            type: "execute_command",
            command_id: id,
            args,
            runtime: {
              agent_id: session.agentId,
              conversation_id: session.conversationId,
            },
          },
          { responseType: "execute_command_response" },
        );
        if (session !== this.session) return;
        if (!result.success) throw new Error(String(result.output));
        this.update({ commandOutput: String(result.output), error: undefined });
        return;
      }
      if (!this.state.turnActive)
        this.echoes.set(otid, { text, anchor: this.state.rows.at(-1)?.key });
      this.update({
        commandOutput: undefined,
        error: undefined,
        turnActive: true,
        activity: "Working · Esc to interrupt",
      });
      this.project(this.transcript.rows());
      await session.send(content ?? text, { otid });
    } catch (error) {
      if (session !== this.session) return;
      this.echoes.delete(otid);
      this.project(this.transcript.rows());
      this.update({
        commandOutput: undefined,
        ...(this.state.activity?.startsWith("Working") &&
        !this.state.device?.isProcessing
          ? { turnActive: false, activity: undefined }
          : {}),
      });
      this.fail(error);
    }
  }

  closeMemory() {
    this.notice({ text: "Memory viewer dismissed", input: "/memory" });
    this.update({ memory: undefined, epoch: this.state.epoch + 1 });
  }

  async setPermissionMode(permissionMode: PermissionMode) {
    const session = this.session;
    if (!session) return false;
    try {
      await session.changeDeviceState({ permissionMode });
      return true;
    } catch (error) {
      if (session === this.session) this.fail(error);
      return false;
    }
  }

  async interrupt() {
    const session = this.session;
    if (!session) return;
    const activity = this.state.activity;
    this.update({ activity: "Interrupt requested" });
    try {
      await session.abort();
    } catch (error) {
      if (this.session !== session) return;
      if (this.state.activity === "Interrupt requested")
        this.update({ activity });
      this.fail(error);
    }
  }

  close(keepPicker = false) {
    const session = this.session;
    this.session = undefined;
    this.modelCatalog = undefined;
    this.turnTokens = undefined;
    for (const approval of this.state.approvals)
      approval.resolve({ behavior: "deny", message: "Disconnected" });
    this.unsubscribeDevice?.();
    this.unsubscribeDevice = undefined;
    session?.close();
    this.update({
      status: "offline",
      turnActive: false,
      turnBytes: 0,
      ...(keepPicker ? {} : { picker: undefined }),
      skills: undefined,
      question: undefined,
      login: false,
      subagents: undefined,
      device: undefined,
      memory: undefined,
      approvals: [],
      pausedQueueIds: undefined,
      queue: [],
      activity: undefined,
    });
  }
}
