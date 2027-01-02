import type { SubagentResult } from "@/agent/subagents";
import type {
  OpenSubagentStatusWriter,
  SubagentLifecycle,
} from "@/agent/subagents/lifecycle";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { type AgentFile, externalFileInput } from "./agent-files";
import { sendAntigravityMessage } from "./antigravity-session";
import { sendClaudeMessage } from "./claude-stream-session";
import { waitForCloudRepositoryClones } from "./cloud-repository-wait";
import { sendCodexMessage } from "./codex-app-server";
import { sendCursorMessage } from "./cursor-session";
import {
  buildExternalWorkerResumeEnv,
  classifyExternalCodingAgentStartupError,
  type ExternalCodingAgentDependencies,
  type ExternalCodingAgentRunOptions,
  type ExternalCodingAgentType,
  type ExternalWorkerResumeEnvDependencies,
  runExternalCodingAgent,
  scrubExternalWorkerResult,
  scrubWorkerListeners,
} from "./external-coding-agent";
import { resolveExternalCodingAgentSkillRoots } from "./external-skill-workspaces";
import type { ExternalWorkerListeners } from "./external-tool-call";
import {
  type NativeSessionCaptureReservation,
  reportNativeSessionCaptureFailure,
} from "./native-session-capture";
import type { NativeSessionOwner } from "./native-session-owner";
import { sendOpenCodeMessage } from "./opencode-session";
import { followRemoteTask } from "./remote-subagent-events";
import { bufferExternalWorkerProgress } from "./task-transcript";

type LaunchExternalTurn = {
  mode: "launch";
  subagentId: string;
  options: ExternalCodingAgentRunOptions;
  deps?: ExternalCodingAgentDependencies;
};

type FollowExternalTurn = {
  mode: "follow";
  follower: Parameters<typeof followRemoteTask>[0];
  subagentId: string;
  agentId: () => string;
  model?: string;
  fallbackError: string;
  startedAt?: number;
  signal?: AbortSignal;
};

type ResumeExternalTurn = {
  mode: "resume";
  files?: AgentFile[];
  type: ExternalCodingAgentType;
  sessionId: string;
  prompt: string;
  parentAgentId: string;
  parentConversationId: string;
  actingUserId?: string | null;
  taskId: string;
  signal?: AbortSignal;
  owner?: NativeSessionOwner;
  listeners: ExternalWorkerListeners;
  beforeStart?: () => Promise<void>;
  openStatusWriter?: OpenSubagentStatusWriter;
  workerEnv?: ExternalWorkerResumeEnvDependencies;
  waitForCloudRepositoryClones?: typeof waitForCloudRepositoryClones;
  sendClaude?: typeof sendClaudeMessage;
  sendCodex?: typeof sendCodexMessage;
  sendCursor?: typeof sendCursorMessage;
};

type ResumeReceipt = {
  mode: "steered" | "resumed" | "continued" | "new_turn";
  turnId?: string;
  lifecycle?: SubagentLifecycle;
  queued?: boolean;
  completion?: Promise<SubagentResult>;
  interrupt?: () => Promise<void>;
};

export function runExternalTurn(
  turn: LaunchExternalTurn,
): Promise<SubagentResult>;
export function runExternalTurn(
  turn: FollowExternalTurn,
): Promise<SubagentResult>;
export function runExternalTurn(
  turn: ResumeExternalTurn,
): Promise<ResumeReceipt>;
export async function runExternalTurn(
  turn: LaunchExternalTurn | FollowExternalTurn | ResumeExternalTurn,
): Promise<SubagentResult | ResumeReceipt> {
  switch (turn.mode) {
    case "launch": {
      const progress = bufferExternalWorkerProgress();
      progress.attach(turn.subagentId);
      return classifyResult(
        await runExternalCodingAgent(
          { ...turn.options, ...progress.listeners },
          turn.deps,
        ),
      );
    }
    case "follow": {
      const final = await followRemoteTask(
        turn.follower,
        turn.subagentId,
        turn.signal,
      );
      return classifyResult({
        agentId: turn.agentId(),
        model: final.model ?? turn.model,
        report: final.result ?? "",
        success: final.status === "completed",
        ...(final.status === "error" && {
          error: final.error ?? turn.fallbackError,
        }),
        totalTokens: final.total_tokens,
        durationMs:
          final.duration_ms ||
          (turn.startedAt === undefined ? 0 : Date.now() - turn.startedAt),
      });
    }
    case "resume":
      return resumeExternalTurn(turn);
  }
}

function classifyResult(result: SubagentResult): SubagentResult {
  const errorCode =
    result.error && classifyExternalCodingAgentStartupError(result.error);
  return !result.success && !result.errorCode && errorCode
    ? { ...result, errorCode }
    : result;
}

async function resumeExternalTurn(
  turn: ResumeExternalTurn,
): Promise<ResumeReceipt> {
  const {
    type,
    sessionId,
    signal,
    parentAgentId,
    parentConversationId,
    owner,
  } = turn;
  signal?.throwIfAborted();
  if (owner?.cloudSkillRepositories?.length) {
    const waitForClones =
      turn.waitForCloudRepositoryClones ?? waitForCloudRepositoryClones;
    await waitForClones(owner.cloudSkillRepositories, { signal });
    signal?.throwIfAborted();
  }
  const cwd = owner?.cwd ?? getCurrentWorkingDirectory();
  const { env, secretEnv, mcpReminder } = await buildExternalWorkerResumeEnv(
    turn,
    turn.workerEnv,
  );
  if (type === "antigravity" && env.GEMINI_API_KEY)
    secretEnv.GEMINI_API_KEY = env.GEMINI_API_KEY;
  const reasoningEffort = owner?.reasoningEffort;
  if (type === "claude-code" && reasoningEffort !== undefined)
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
  signal?.throwIfAborted();
  const input = turn.files?.length
    ? await externalFileInput(turn.prompt, turn.files, type)
    : { prompt: turn.prompt };
  signal?.throwIfAborted();
  const options = {
    ...input,
    ...scrubWorkerListeners(turn.listeners, secretEnv),
    sessionId,
    signal,
    parentAgentId,
    parentConversationId,
    cwd,
    cloudSkillRepositories: owner?.cloudSkillRepositories,
    model: owner?.model,
    reasoningEffort,
    mcpReminder,
    skillRoots: resolveExternalCodingAgentSkillRoots(
      cwd,
      owner?.cloudSkillRepositories,
      turn.workerEnv?.env ?? process.env,
      type,
      owner?.forwardedSkillsId,
    ),
    traceContext: {
      actingUserId: turn.actingUserId,
      secretValues: Object.values(secretEnv),
      parent_agent_id: parentAgentId,
      parent_conversation_id: parentConversationId,
      task_id: turn.taskId,
    },
    beforeStart: turn.beforeStart,
    openStatusWriter: turn.openStatusWriter,
    scrubText: (text: string) => scrubSecretsFromString(text, secretEnv),
  };
  let receipt: ResumeReceipt;
  switch (type) {
    case "codex":
      receipt = await (turn.sendCodex ?? sendCodexMessage)(
        { ...options, threadId: sessionId },
        { env },
      );
      break;
    case "claude-code":
      receipt = await (turn.sendClaude ?? sendClaudeMessage)(options, { env });
      break;
    case "cursor":
      receipt = await (turn.sendCursor ?? sendCursorMessage)(
        options,
        env,
        secretEnv,
      );
      break;
    case "antigravity":
      receipt = sendAntigravityMessage(
        { ...options, resumeSessionId: sessionId },
        env,
        secretEnv,
      );
      break;
    case "opencode":
      receipt = await sendOpenCodeMessage(options, env);
      break;
  }
  return {
    ...receipt,
    completion: receipt.completion?.then((result) =>
      classifyResult(scrubExternalWorkerResult(result, secretEnv)),
    ),
  };
}

export function finishExternalTurnCapture(
  completion: Promise<unknown>,
  reservation: NativeSessionCaptureReservation | undefined,
  source: "claude_code" | "codex",
  sessionId: string,
): Promise<void> | undefined {
  if (!reservation) return;
  const capture = () => reservation.capture();
  return completion
    .then(capture, capture)
    .catch((error) =>
      reportNativeSessionCaptureFailure(source, sessionId, error),
    );
}
