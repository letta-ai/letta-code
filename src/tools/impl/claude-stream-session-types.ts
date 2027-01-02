import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { SubagentResult } from "@/agent/subagents";
import type {
  OpenSubagentStatusWriter,
  SubagentLifecycle,
} from "@/agent/subagents/lifecycle";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";
import type { ExternalTraceContext } from "./external-llm-trace-session";
import type {
  ExternalTextListener,
  ExternalToolCallListener,
  ExternalWorkerListeners,
} from "./external-tool-call";

export interface ClaudeSessionTransport {
  process: Pick<
    ChildProcessWithoutNullStreams,
    "stdout" | "stderr" | "stdin"
  > & {
    once(
      event: "exit",
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): void;
  };
  completion: Promise<{
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
  }>;
  wasAborted(): boolean;
}

export interface PendingControl {
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface TurnWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface ClaudeSession {
  sessionId: string;
  transport: ClaudeSessionTransport;
  model?: string;
  startedAt: number;
  stderr: string;
  lifecycle: SubagentLifecycle;
  scrubText?: (text: string) => string;
  stopRequested: boolean;
  protocolError?: string;
  settled: boolean;
  exited: boolean;
  exit: Promise<void>;
  latestInputUuid?: string;
  unacknowledgedInputs: Set<string>;
  acknowledgesInputs: boolean;
  pendingSteers: number;
  queuedSteer: boolean;
  interruptible: boolean;
  awaitingReplacementStart: boolean;
  suppressedResult?: Record<string, unknown>;
  resultCount: number;
  totalTokens?: number;
  idleOnBackgroundTasks: boolean;
  controlResponseTimeoutMs: number;
  turnWaiters: Set<TurnWaiter>;
  writeLock: Promise<void>;
  completion: Promise<SubagentResult>;
  resolve: (result: SubagentResult) => void;
  pendingControls: Map<string, PendingControl>;
  abortController: AbortController;
  removeUpstreamAbort: () => void;
  onToolCall?: ExternalToolCallListener;
  seenToolCallIds: Set<string>;
  onText?: ExternalTextListener;
  seenTextBlocks: Set<string>;
  streams: Map<
    string,
    {
      id: string;
      stop_reason?: unknown;
      deferredText?: Set<string>;
      blocks: Map<
        number,
        { type: "text" | "thinking"; text: string; complete: boolean }
      >;
    }
  >;
  onToolResult?: ExternalWorkerListeners["onToolResult"];
  onReasoning?: ExternalWorkerListeners["onReasoning"];
  toolNames: Map<string, string>;
}

export interface ClaudeTurnOptions
  extends Pick<ExternalWorkerListeners, "onToolResult" | "onReasoning"> {
  traceContext?: ExternalTraceContext;
  prompt: string;
  images?: Base64ImageContentPart[];
  parentAgentId: string;
  cwd: string;
  skillRoots?: string[];
  model?: string;
  reasoningEffort?: string;
  mcpReminder?: string;
  signal?: AbortSignal;
  resumeSessionId?: string;
  sessionId?: string;
  sessionName?: string;
  onStarted?: (sessionId: string) => void;
  onToolCall?: ExternalToolCallListener;
  onText?: ExternalTextListener;
  beforeStart?: () => Promise<void>;
  lifecycle?: SubagentLifecycle;
  openStatusWriter?: OpenSubagentStatusWriter;
  scrubText?: (text: string) => string;
}

export interface ClaudeMessageReceipt {
  mode: "steered" | "resumed";
  queued?: boolean;
  sessionId: string;
  completion?: Promise<SubagentResult>;
  interrupt?: () => Promise<void>;
}

export interface ClaudeSessionDependencies {
  createTransport?: (options: {
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }) => ClaudeSessionTransport;
  env?: NodeJS.ProcessEnv;
  createSessionId?: () => string;
  backgroundTaskWaitCapMs?: number;
  controlResponseTimeoutMs?: number;
  settledExitGraceMs?: number;
}
