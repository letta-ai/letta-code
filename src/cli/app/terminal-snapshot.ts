import type {
  CanUseToolContext,
  CanUseToolResponse,
  LettaCodeModelEntry,
  LettaCodeSession,
  SDKQueueItem,
  SessionDeviceStatus,
  TranscriptRow,
} from "@letta-ai/letta-agent-sdk";
import type { ModelReasoningSelection } from "@/agent/model";
import type { AskUserQuestionReceipt } from "@/ask-user-question";
import type { SessionModelConfiguration } from "@/cli/app/session-model-selection";
import type { sessionSubagents } from "@/cli/app/session-subagents";
import type { ExecutionPhase } from "@/cli/helpers/phase-visuals";
import type { SubagentGroupItem } from "@/cli/helpers/subagent-aggregation";
import type {
  CommandSearchResult,
  ConnectProviderEntry,
  MemoryFileEntry,
} from "@/types/protocol_v2";
import type {
  HookSettingsView,
  StatuslinePanels,
} from "@/types/terminal-customizations";

export type Approval = {
  name: string;
  input: Record<string, unknown>;
  context?: CanUseToolContext;
  workspaceTrust?: string;
  resolve: (answer: CanUseToolResponse) => void;
};

export type Skill = {
  name: string;
  path: string;
  label: string;
  description: string;
  enabled: boolean;
  fixed?: boolean;
};

export type WireMessage<T> = { [K in keyof T]: T[K] };

export type SessionDialog =
  | { kind: "toolset" }
  | { kind: "feedback" }
  | {
      kind: "hooks";
      event?: HookSettingsView["events"][number]["event"];
      settings?: HookSettingsView;
      busy?: boolean;
      error?: string;
    }
  | {
      kind: "search";
      query: string;
      loading?: boolean;
      results?: CommandSearchResult[];
    }
  | {
      kind: "connect";
      provider?: string;
      providers?: ConnectProviderEntry[];
      busy?: string;
      error?: string;
    };

export type Snapshot = {
  rows: readonly TranscriptRow[];
  committed: number;
  notices: readonly {
    id: string;
    index: number;
    group?: SubagentGroupItem;
    toolCallIds?: string[];
    input?: string;
    level?: "warning";
    text: string;
  }[];
  turnBytes: number;
  turnActive: boolean;
  executionPhase?: ExecutionPhase;
  epoch: number;
  queue: readonly SDKQueueItem[];
  pausedQueueIds?: readonly string[];
  resumedHistory?: boolean;
  approvals: readonly Approval[];
  status: "connecting" | "online" | "offline";
  error?: string;
  commandOutput?: string;
  exitMessage?: string;
  device?: SessionDeviceStatus;
  question?: AskUserQuestionReceipt;
  login?: boolean;
  help?: boolean;
  model?: string;
  modelConfiguration?: SessionModelConfiguration;
  modelEntry?: LettaCodeModelEntry;
  modelEffort?: ModelReasoningSelection;
  modelHasDistinctMaxTier?: boolean;
  agentId?: string;
  agentName?: string;
  subagents?: ReturnType<typeof sessionSubagents>;
  tokens?: number;
  lastTurnTokens?: number;
  picker?: {
    kind: "agents" | "resume" | "model";
    loading?: boolean;
    after?: string;
    models?: LettaCodeModelEntry[];
    handles?: string[] | null;
    aliases?: Record<string, string>;
  };
  skills?: Skill[];
  memory?: {
    agentId: string;
    conversationId?: string;
    entries: MemoryFileEntry[];
  };
  activity?: string;
  statuslinePanels?: StatuslinePanels;
  dialog?: SessionDialog;
};

export type SessionCommandHost = {
  session: LettaCodeSession;
  live: () => boolean;
  state: () => Snapshot;
  update: (patch: Partial<Snapshot>) => void;
  switchTarget: (target: string) => void;
  refreshModels: () => void;
};
