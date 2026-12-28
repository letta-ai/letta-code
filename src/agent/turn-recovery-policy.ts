import { randomUUID } from "node:crypto";
import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { ApprovalCreate } from "@letta-ai/letta-client/resources/agents/messages";
import { INTERRUPT_RECOVERY_ALERT } from "@/agent/prompt-assets";
import { isZaiNonRetryableError } from "@/cli/helpers/zai-errors";
import type { StopReasonType } from "@/types/protocol_v2";
import {
  findCloudflareJsonError,
  getCloudflareEdgeRetryability,
  isCloudflareRateLimitError,
} from "@/utils/cloudflare-edge-error";

const INVALID_TOOL_CALL_IDS_FRAGMENT = "invalid tool call ids";
const APPROVAL_PENDING_DETAIL_FRAGMENT = "waiting for approval";
const CONVERSATION_BUSY_DETAIL_FRAGMENTS = [
  "is currently being processed",
  "busy with another active run",
];
const CONVERSATION_BUSY_RUN_ID_PATTERN = /\brun_id=([A-Za-z0-9_-]+)/i;
const EMPTY_RESPONSE_DETAIL_FRAGMENT = "empty content in";
const RETRYABLE_PROVIDER_DETAIL_PATTERNS = [
  "Anthropic API error",
  "OpenAI API error",
  "Google Vertex API error",
  "ChatGPT API error",
  "ChatGPT server error",
  "Connection error during Anthropic streaming",
  "Connection error during OpenRouter streaming",
  "Connection error during streaming",
  "upstream connect error",
  "connection termination",
  "peer closed connection",
  "incomplete chunked read",
  "Network error",
  "Connection error",
  "Request timed out",
  "overloaded",
  "api_error",
  "server_error",
  "server error",
  "internal_error",
  "internal error",
  "service_unavailable",
  "service unavailable",
  "You can retry your request",
  "retry your request",
  "WebSocket closed",
  "websocket closed",
  "WebSocket error",
  "websocket error",
  "Connection ended",
  "connection ended",
  "connection lost",
  "other side closed",
  "fetch failed",
  "socket hang up",
  "Socket connection was closed",
  "socket connection was closed",
  "ended without",
  "http2 request did not get a response",
  "terminated",
];
const NON_RETRYABLE_PROVIDER_DETAIL_PATTERNS = [
  "invalid api key",
  "incorrect api key",
  "authentication error",
  "authentication failed",
  "unauthorized",
  "permission denied",
  "forbidden",
  "invalid_request_error",
  "invalid model",
  "model_not_found",
  "context_length_exceeded",
  "invalid_encrypted_content",
];
const NON_RETRYABLE_RUN_ERROR_TYPES = [
  "llm_authentication",
  "llm_bad_request",
  "llm_insufficient_credits",
  "llm_permission_denied",
  "llm_not_found",
  "llm_unprocessable_entity",
];
const NON_RETRYABLE_429_REASONS = [
  "agents-limit-exceeded",
  "exceeded-quota",
  "free-usage-exceeded",
  "premium-usage-exceeded",
  "standard-usage-exceeded",
  "basic-usage-exceeded",
  "not-enough-credits",
];
const NON_RETRYABLE_QUOTA_DETAIL_PATTERNS = [
  "hosted model usage limit",
  "out of credits",
  "insufficient_quota",
  "insufficient_credits",
  "insufficient credits",
  "usage_limit_reached",
];
const NON_RETRYABLE_4XX_PATTERN =
  /Error code:\s*4(0[0-8]|1\d|2[0-8]|3\d|4\d|51)/i;
const RETRYABLE_429_PATTERN = /Error code:\s*429|rate limit|too many requests/i;
const DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS = 1000;
const CLOUDFLARE_EDGE_RETRY_BASE_DELAY_MS = 5000;
const CONVERSATION_BUSY_RETRY_BASE_DELAY_MS = 10000;
const EMPTY_RESPONSE_RETRY_BASE_DELAY_MS = 500;

export function isQuotaLimitErrorDetail(detail: unknown): boolean {
  return hasNonRetryableQuotaDetail(detail);
}

function hasNonRetryableQuotaDetail(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  const normalized = detail.toLowerCase();
  return (
    NON_RETRYABLE_429_REASONS.some((reason) => normalized.includes(reason)) ||
    NON_RETRYABLE_QUOTA_DETAIL_PATTERNS.some((pattern) =>
      normalized.includes(pattern),
    )
  );
}

function isNonRetryableRunErrorType(errorType: unknown): boolean {
  return (
    typeof errorType === "string" &&
    NON_RETRYABLE_RUN_ERROR_TYPES.includes(errorType)
  );
}

export function isInvalidToolCallIdsError(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  return detail.toLowerCase().includes(INVALID_TOOL_CALL_IDS_FRAGMENT);
}

export function isApprovalPendingError(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  return detail.toLowerCase().includes(APPROVAL_PENDING_DETAIL_FRAGMENT);
}

export function isConversationBusyError(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  const normalized = detail.toLowerCase();
  return CONVERSATION_BUSY_DETAIL_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}

export function extractConversationBusyRunId(detail: unknown): string | null {
  if (typeof detail !== "string" || !isConversationBusyError(detail)) {
    return null;
  }

  return detail.match(CONVERSATION_BUSY_RUN_ID_PATTERN)?.[1] ?? null;
}

export function isEmptyResponseError(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  return detail.toLowerCase().includes(EMPTY_RESPONSE_DETAIL_FRAGMENT);
}

export function isProviderStreamTimeoutDetail(detail: unknown): boolean {
  return (
    typeof detail === "string" &&
    /\bstream sent no output within|\bstream sent no events for\b|\bstream(?:ing)? (?:timed out|timeout)\b/i.test(
      detail,
    )
  );
}

export function isProviderTimeoutDetail(detail: unknown): boolean {
  return (
    isProviderStreamTimeoutDetail(detail) ||
    (typeof detail === "string" && /\bmodel request timed out\b/i.test(detail))
  );
}

export function isProviderTimeoutError(
  errorInfo:
    | { error_type?: unknown; detail?: unknown; message?: unknown }
    | null
    | undefined,
): boolean {
  if (!errorInfo) return false;
  return (
    errorInfo.error_type === "llm_timeout" ||
    isProviderTimeoutDetail(errorInfo.detail) ||
    isProviderTimeoutDetail(errorInfo.message)
  );
}

export function isRetryableProviderErrorDetail(detail: unknown): boolean {
  const cloudflareRetryable = getCloudflareEdgeRetryability(detail);
  if (cloudflareRetryable !== undefined) return cloudflareRetryable;
  if (typeof detail !== "string") return false;
  return RETRYABLE_PROVIDER_DETAIL_PATTERNS.some((pattern) =>
    detail.includes(pattern),
  );
}

export function isNonRetryableProviderErrorDetail(detail: unknown): boolean {
  if (typeof detail !== "string") return false;
  if (isZaiNonRetryableError(detail)) return true;
  const normalized = detail.toLowerCase();
  if (NON_RETRYABLE_4XX_PATTERN.test(detail)) return true;
  return NON_RETRYABLE_PROVIDER_DETAIL_PATTERNS.some((pattern) =>
    normalized.includes(pattern),
  );
}

export function shouldRetryRunMetadataError(
  errorType: unknown,
  detail: unknown,
): boolean {
  const explicitLlmError = errorType === "llm_error";
  const nonRetryableErrorType = isNonRetryableRunErrorType(errorType);
  const nonRetryableQuotaDetail = hasNonRetryableQuotaDetail(detail);
  const retryable429Detail =
    typeof detail === "string" && RETRYABLE_429_PATTERN.test(detail);
  const retryableDetail =
    isRetryableProviderErrorDetail(detail) ||
    isProviderStreamTimeoutDetail(detail);
  const nonRetryableDetail = isNonRetryableProviderErrorDetail(detail);

  if (nonRetryableErrorType) return false;
  if (nonRetryableQuotaDetail) return false;
  if (nonRetryableDetail && !retryable429Detail) return false;
  if (explicitLlmError) return true;
  return retryable429Detail || retryableDetail;
}

export function shouldRetryPostStreamRunError(opts: {
  stopReason: StopReasonType;
  errorType?: unknown;
  detail?: unknown;
  retryable?: boolean;
}): boolean {
  if (opts.retryable === false) return false;
  if (opts.retryable === true) return true;
  if (shouldRetryRunMetadataError(opts.errorType, opts.detail)) return true;
  if (opts.stopReason !== "llm_api_error") return false;
  if (isNonRetryableRunErrorType(opts.errorType)) return false;
  if (hasNonRetryableQuotaDetail(opts.detail)) return false;
  if (isNonRetryableProviderErrorDetail(opts.detail)) return false;

  return true;
}

export function normalizeStreamErrorTypeToStopReason(
  errorType: unknown,
): StopReasonType {
  if (errorType === "llm_error" || errorType === "llm_api_error") {
    return "llm_api_error";
  }

  if (errorType === "internal_error" || errorType === "stream_incomplete") {
    return "error";
  }

  return "error";
}

export function isEmptyResponseRetryable(
  errorType: unknown,
  detail: unknown,
  emptyResponseRetries: number,
  maxEmptyResponseRetries: number,
): boolean {
  if (emptyResponseRetries >= maxEmptyResponseRetries) return false;
  if (errorType !== "llm_error") return false;
  return isEmptyResponseError(detail);
}

export function shouldRetryPreStreamTransientError(opts: {
  status: number | undefined;
  detail: unknown;
}): boolean {
  const { status, detail } = opts;
  const cloudflareRetryable = getCloudflareEdgeRetryability(detail);
  if (cloudflareRetryable !== undefined) return cloudflareRetryable;
  if (hasNonRetryableQuotaDetail(detail)) return false;

  if (status === 429) {
    return true;
  }
  if (status !== undefined && status >= 500) return true;
  if (status !== undefined && status >= 400) return false;

  const retryable429Detail =
    typeof detail === "string" && RETRYABLE_429_PATTERN.test(detail);
  if (retryable429Detail) return true;
  if (isNonRetryableProviderErrorDetail(detail)) return false;
  return isRetryableProviderErrorDetail(detail);
}

export function parseRetryAfterHeaderMs(
  retryAfterValue: string | null | undefined,
): number | null {
  if (!retryAfterValue) return null;

  const seconds = Number(retryAfterValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const retryAtMs = Date.parse(retryAfterValue);
  if (Number.isNaN(retryAtMs)) return null;

  const delayMs = retryAtMs - Date.now();
  return delayMs > 0 ? delayMs : 0;
}

export type RetryDelayCategory =
  | "transient_provider"
  | "conversation_busy"
  | "empty_response";

export function getRetryDelayMs(opts: {
  category: RetryDelayCategory;
  attempt: number;
  detail?: unknown;
  retryAfterMs?: number | null;
}): number {
  const { category, attempt, detail, retryAfterMs = null } = opts;

  if (category === "transient_provider") {
    const cloudflareEdgeRetry =
      getCloudflareEdgeRetryability(detail) === true &&
      !isCloudflareRateLimitError(detail) &&
      !(typeof detail === "string" && RETRYABLE_429_PATTERN.test(detail));
    if (cloudflareEdgeRetry) {
      const backoffMs =
        CLOUDFLARE_EDGE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      return retryAfterMs === null
        ? backoffMs
        : Math.min(retryAfterMs, backoffMs);
    }
    if (retryAfterMs !== null) return retryAfterMs;
    return DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  }

  if (category === "conversation_busy") {
    return CONVERSATION_BUSY_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  }

  return EMPTY_RESPONSE_RETRY_BASE_DELAY_MS * attempt;
}

export function getTransientRetryDelayMs(opts: {
  attempt: number;
  detail: unknown;
  retryAfterMs?: number | null;
}): number {
  return getRetryDelayMs({
    category: "transient_provider",
    attempt: opts.attempt,
    detail: opts.detail,
    retryAfterMs: opts.retryAfterMs,
  });
}

export type PreStreamConflictKind =
  | "approval_pending"
  | "conversation_busy"
  | null;

export type PreStreamErrorAction =
  | "resolve_approval_pending"
  | "retry_conversation_busy"
  | "retry_transient"
  | "rethrow";

export interface PreStreamErrorOptions {
  status?: number;
  transientRetries?: number;
  maxTransientRetries?: number;
}

export function classifyPreStreamConflict(
  detail: unknown,
): PreStreamConflictKind {
  if (isApprovalPendingError(detail)) return "approval_pending";
  if (isConversationBusyError(detail)) return "conversation_busy";
  return null;
}

export function getPreStreamErrorAction(
  detail: unknown,
  conversationBusyRetries: number,
  maxConversationBusyRetries: number,
  opts?: PreStreamErrorOptions,
): PreStreamErrorAction {
  const kind = findCloudflareJsonError(detail)
    ? null
    : classifyPreStreamConflict(detail);

  if (kind === "approval_pending") {
    return "resolve_approval_pending";
  }

  if (
    kind === "conversation_busy" &&
    conversationBusyRetries < maxConversationBusyRetries
  ) {
    return "retry_conversation_busy";
  }

  if (
    opts &&
    shouldRetryPreStreamTransientError({ status: opts.status, detail }) &&
    (opts.transientRetries ?? 0) < (opts.maxTransientRetries ?? 0)
  ) {
    return "retry_transient";
  }

  return "rethrow";
}

export function extractConflictDetail(error: unknown): string {
  const cloudflare = findCloudflareJsonError(error);
  if (cloudflare) return JSON.stringify(cloudflare);

  if (error && typeof error === "object" && "error" in error) {
    const errObj = (error as Record<string, unknown>).error;
    if (typeof errObj === "string") return errObj;
    if (errObj && typeof errObj === "object") {
      const outer = errObj as Record<string, unknown>;
      if (outer.error && typeof outer.error === "object") {
        const nested = outer.error as Record<string, unknown>;
        if (typeof nested.detail === "string") return nested.detail;
        if (typeof nested.message === "string") return nested.message;
      }
      if (typeof outer.error === "string") return outer.error;
      if (typeof outer.detail === "string") return outer.detail;
      if (typeof outer.message === "string") return outer.message;
    }
  }
  if (error instanceof Error) return error.message;
  return "";
}

export interface PendingApprovalInfo {
  toolCallId: string;
  toolName: string;
  toolArgs: string;
}

export type TurnInterruptionCause = "explicit_user" | "transport";

export function buildInterruptRecoveryMessage(
  cause: TurnInterruptionCause | undefined,
): MessageCreate | null {
  if (cause !== "explicit_user") return null;
  return {
    role: "user",
    content: INTERRUPT_RECOVERY_ALERT,
    otid: randomUUID(),
  };
}

export const STALE_APPROVAL_RECOVERY_DENIAL_REASON =
  "The agent harness automatically closed this stale pending tool call to recover from a client/server state desync: the server was still waiting on a result for it, but the harness had no matching tool execution in flight and no result was ever recorded. It was not denied by the user or a permissions policy. The harness can't tell whether it ran, so check whether its effect already happened before running it again.";

export const STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON =
  "The agent harness closed this pending tool call while recovering from an interrupted turn. The call had started, but its result was not recorded, so it may or may not have run. Check whether its effect already happened before running it again.";

export function buildFreshDenialApprovals(
  serverApprovals: PendingApprovalInfo[],
  denialReason: string,
): NonNullable<ApprovalCreate["approvals"]> {
  return serverApprovals.map((approval) => ({
    type: "approval" as const,
    tool_call_id: approval.toolCallId,
    approve: false,
    reason: denialReason,
  }));
}

export function refreshInputOtidsForNewRequest<
  T extends MessageCreate | ApprovalCreate,
>(currentInput: T[]): T[] {
  return currentInput.map((item) => ({
    ...item,
    otid: randomUUID(),
  })) as T[];
}

export function rebuildInputWithFreshDenials(
  currentInput: Array<MessageCreate | ApprovalCreate>,
  serverApprovals: PendingApprovalInfo[],
  denialReason: string,
  preserveMessageOtids = false,
): Array<MessageCreate | ApprovalCreate> {
  const localResults = new Map<
    string,
    NonNullable<ApprovalCreate["approvals"]>[number]
  >();
  for (const item of currentInput) {
    if (item?.type === "approval") {
      for (const result of item.approvals ?? []) {
        if (result.tool_call_id) {
          localResults.set(result.tool_call_id, result);
        }
      }
    }
  }
  const content = currentInput.filter((item) => item?.type !== "approval");
  const stripped = preserveMessageOtids
    ? content
    : refreshInputOtidsForNewRequest(content);

  if (serverApprovals.length > 0) {
    const denials: ApprovalCreate = {
      type: "approval",
      approvals: buildFreshDenialApprovals(serverApprovals, denialReason).map(
        (denial) => localResults.get(denial.tool_call_id) ?? denial,
      ),
      otid: randomUUID(),
    };
    return [denials, ...stripped];
  }

  return stripped;
}

export function shouldAttemptApprovalRecovery(opts: {
  approvalPendingDetected: boolean;
  retries: number;
  maxRetries: number;
}): boolean {
  return opts.approvalPendingDetected && opts.retries < opts.maxRetries;
}

const CHATGPT_USAGE_LIMIT_FRAGMENT = "usage_limit_reached";
const CHATGPT_OAUTH_PROVIDER_TYPE = "chatgpt_oauth";
const BYOK_PROVIDER_CATEGORY = "byok";

export interface ChatGPTUsageLimitDetail {
  planType: string | null;
  resetsAt: number | null;
}

export interface ChatGPTUsageLimitErrorInput {
  message?: unknown;
  detail?: unknown;
  errorCode?: unknown;
  error_code?: unknown;
  raw?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUsageLimitCode(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.toLowerCase() === CHATGPT_USAGE_LIMIT_FRAGMENT
  );
}

function parseUsageLimitRecord(value: unknown): ChatGPTUsageLimitDetail | null {
  if (!isRecord(value)) return null;

  const errorObj = isRecord(value.error) ? value.error : value;
  if (
    !isUsageLimitCode(errorObj.type) &&
    !isUsageLimitCode(errorObj.errorCode) &&
    !isUsageLimitCode(errorObj.error_code)
  ) {
    return null;
  }

  const planType =
    typeof errorObj.plan_type === "string" && errorObj.plan_type.length > 0
      ? errorObj.plan_type
      : null;

  let resetsAt: number | null = null;
  if (typeof errorObj.resets_at === "number" && errorObj.resets_at > 0) {
    resetsAt = errorObj.resets_at * 1000;
  } else if (
    typeof errorObj.resets_in_seconds === "number" &&
    errorObj.resets_in_seconds > 0
  ) {
    resetsAt = Date.now() + errorObj.resets_in_seconds * 1000;
  }

  return { planType, resetsAt };
}

function parseUsageLimitString(value: unknown): ChatGPTUsageLimitDetail | null {
  if (typeof value !== "string") return null;
  if (!value.toLowerCase().includes(CHATGPT_USAGE_LIMIT_FRAGMENT)) return null;

  const fallback: ChatGPTUsageLimitDetail = { planType: null, resetsAt: null };
  const jsonStart = value.indexOf("{");
  const jsonEnd = value.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return fallback;

  try {
    return (
      parseUsageLimitRecord(JSON.parse(value.slice(jsonStart, jsonEnd + 1))) ??
      fallback
    );
  } catch {
    return fallback;
  }
}

export function parseChatGPTUsageLimitDetail(
  error: unknown,
): ChatGPTUsageLimitDetail | null {
  const stringDetail = parseUsageLimitString(error);
  if (stringDetail) return stringDetail;
  if (!isRecord(error)) return null;

  const structured = error as ChatGPTUsageLimitErrorInput;
  const rawDetail =
    parseUsageLimitRecord(structured.raw) ??
    parseUsageLimitString(structured.raw);
  if (rawDetail) return rawDetail;

  const detail = parseUsageLimitString(structured.detail);
  if (detail) return detail;
  const message = parseUsageLimitString(structured.message);
  if (message) return message;

  if (
    isUsageLimitCode(structured.errorCode) ||
    isUsageLimitCode(structured.error_code)
  ) {
    return { planType: null, resetsAt: null };
  }

  return null;
}

const CHATGPT_MODEL_UNSUPPORTED_FRAGMENTS = [
  "model_not_found",
  "not supported when using codex with a chatgpt account",
];

function hasModelUnsupportedText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.toLowerCase();
  return CHATGPT_MODEL_UNSUPPORTED_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}

export function isChatGPTModelUnsupportedError(error: unknown): boolean {
  if (hasModelUnsupportedText(error)) return true;
  if (!isRecord(error)) return false;
  const structured = error as ChatGPTUsageLimitErrorInput;
  if (
    hasModelUnsupportedText(structured.detail) ||
    hasModelUnsupportedText(structured.message) ||
    hasModelUnsupportedText(structured.errorCode) ||
    hasModelUnsupportedText(structured.error_code) ||
    hasModelUnsupportedText(structured.raw)
  ) {
    return true;
  }
  if (!isRecord(structured.raw)) return false;
  try {
    return hasModelUnsupportedText(JSON.stringify(structured.raw));
  } catch {
    return false;
  }
}

export interface ChatGPTFailoverModelEntry {
  handle: string;
  providerType?: string;
  providerCategory?: string;
}

function isChatGPTByokModel(model: ChatGPTFailoverModelEntry): boolean {
  return (
    model.providerType === CHATGPT_OAUTH_PROVIDER_TYPE &&
    model.providerCategory === BYOK_PROVIDER_CATEGORY
  );
}

export function selectChatGPTQuotaFailoverHandle(params: {
  currentHandle: string;
  models: ChatGPTFailoverModelEntry[];
  exhaustedProviders: ReadonlySet<string>;
  random?: () => number;
}): string | null {
  const { currentHandle, models, exhaustedProviders } = params;
  const random = params.random ?? Math.random;

  const slashIndex = currentHandle.indexOf("/");
  if (slashIndex <= 0) return null;
  const currentProvider = currentHandle.slice(0, slashIndex);
  const modelSuffix = currentHandle.slice(slashIndex + 1);
  if (!modelSuffix) return null;

  const currentEntry = models.find((m) => m.handle === currentHandle);
  if (!currentEntry || !isChatGPTByokModel(currentEntry)) return null;

  const candidates = models.filter((m) => {
    if (!isChatGPTByokModel(m)) return false;
    const idx = m.handle.indexOf("/");
    if (idx <= 0) return false;
    const provider = m.handle.slice(0, idx);
    if (provider === currentProvider) return false;
    if (exhaustedProviders.has(provider)) return false;
    return m.handle.slice(idx + 1) === modelSuffix;
  });

  if (candidates.length === 0) return null;

  const index = Math.min(
    Math.floor(random() * candidates.length),
    candidates.length - 1,
  );
  return candidates[index]?.handle ?? null;
}
