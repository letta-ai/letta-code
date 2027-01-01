import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ApiRequestError, apiRequest } from "./request";

export interface EnvironmentMetadata {
  os?: string;
  lettaCodeVersion?: string;
  nodeVersion?: string;
  environmentMessageProtocol?: string;
  workingDirectory?: string;
  gitBranch?: string;
  supported_commands?: string[];
  launch_subagent_notify_caller?: boolean;
  launch_subagent_reasoning_effort?: boolean;
  external_fork_context?: boolean;
  worker_persists_status?: boolean;
  subagent_message?: boolean;
  [key: string]: unknown;
}

export interface EnvironmentConnection {
  id: string;
  connectionId: string | null;
  deviceId: string;
  listenerInstanceId?: string;
  connectionName: string;
  status?: "online" | "paused" | "offline";
  organizationId: string;
  userId?: string;
  apiKeyOwner?: string;
  podId: string | null;
  connectedAt: number | null;
  lastHeartbeat: number | null;
  lastSeenAt: number;
  firstSeenAt: number;
  currentMode?: string;
  metadata?: EnvironmentMetadata;
}

export interface ListEnvironmentsResponse {
  connections: EnvironmentConnection[];
  hasNextPage: boolean;
}

export type SendEnvironmentMessageBody = Record<string, unknown> & {
  messages: Array<Record<string, unknown>>;
  agentId?: string;
  conversationId?: string | null;
};

export interface SendEnvironmentMessageResponse {
  success: boolean;
  message: string;
}

export interface CreateAgentSandboxResponse {
  resumed?: boolean;
  restored?: boolean;
  sandboxId: string;
  deviceId: string;
  connectionName: string;
}

export async function listEnvironments(
  options: {
    limit?: number;
    after?: string;
    onlineOnly?: boolean;
    includeOffline?: boolean;
  } = {},
): Promise<ListEnvironmentsResponse> {
  return apiRequest<ListEnvironmentsResponse>(
    "GET",
    "/v1/environments",
    undefined,
    {
      query: {
        limit: options.limit,
        after: options.after,
        onlineOnly: options.onlineOnly,
        includeOffline: options.includeOffline,
      },
    },
  );
}

export async function sendEnvironmentMessage(
  connectionId: string,
  body: SendEnvironmentMessageBody,
): Promise<SendEnvironmentMessageResponse> {
  return apiRequest<SendEnvironmentMessageResponse>(
    "POST",
    `/v1/environments/${encodeURIComponent(connectionId)}/messages`,
    body,
  );
}

export async function getEnvironmentConnection(
  deviceId: string,
): Promise<EnvironmentConnection> {
  return apiRequest<EnvironmentConnection>(
    "GET",
    `/v1/environments/${encodeURIComponent(deviceId)}`,
  );
}

export const SUBAGENT_CLOUD_OPTIONS_ENV = "LETTA_SUBAGENT_CLOUD_OPTIONS";

export interface AgentSandboxOptions {
  githubRepositories?: Array<{ owner: string; repo: string; commit?: string }>;
  sandboxSize?: "regular" | "large" | "xlarge";
  waitForClones?: boolean;
}

export class WorkerSandboxExpiredError extends Error {
  constructor() {
    super(
      "The worker's cloud sandbox expired and was deleted. Launch a new worker with Handoff.",
    );
  }
}

export class CloudSandboxAccessDeniedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    cause: ApiRequestError,
  ) {
    super(message, { cause });
    this.name = "CloudSandboxAccessDeniedError";
  }
}

const SANDBOX_ACCESS_DENIAL_CODES = new Set([
  "SANDBOX_SIZE_CHOICE_DISABLED",
  "CLOUD_SANDBOX_DISABLED",
  "CLOUD_SANDBOX_NOT_INCLUDED",
  "SANDBOX_CREDITS_EXHAUSTED",
  "agents-limit-exceeded",
]);

function getSandboxAccessDeniedError(
  error: unknown,
): CloudSandboxAccessDeniedError | undefined {
  if (!(error instanceof ApiRequestError) || error.status !== 403)
    return undefined;
  try {
    const body = JSON.parse(error.responseText) as {
      errorCode?: unknown;
      code?: unknown;
      message?: unknown;
    } | null;
    const code = body?.errorCode ?? body?.code;
    if (typeof code === "string" && SANDBOX_ACCESS_DENIAL_CODES.has(code)) {
      return new CloudSandboxAccessDeniedError(
        code,
        typeof body?.message === "string" ? body.message : error.message,
        error,
      );
    }
  } catch {}
  return undefined;
}

export function isSandboxExpiredResponse(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  if (error.status === 410) return true;
  try {
    return JSON.parse(error.responseText)?.code === "SANDBOX_EXPIRED";
  } catch {
    return false;
  }
}

const SANDBOX_CREATE_RETRY_STATUSES = new Set([502, 503, 504, 520, 522, 523]);

export interface SandboxWorkerRestore {
  source: "codex" | "claude_code";
  sessionId: string;
}

interface CreateAgentSandboxOptions extends AgentSandboxOptions {
  conversationId?: string;
  resumeOnly?: boolean;
  restoreWorker?: SandboxWorkerRestore;
  retryDelay?: (ms: number) => Promise<void>;
}

export async function createAgentSandbox(
  agentId: string,
  options: CreateAgentSandboxOptions = {},
  request: typeof apiRequest = apiRequest,
): Promise<CreateAgentSandboxResponse> {
  const conversationId =
    options.conversationId === "default" ? undefined : options.conversationId;
  const path = `/v1/agents/${encodeURIComponent(agentId)}/sandboxes`;
  const body = {
    ...(conversationId && { conversationId }),
    ...(options.resumeOnly && { resumeOnly: true }),
    ...(options.resumeOnly &&
      options.restoreWorker && {
        restoreWorker: options.restoreWorker,
      }),
    ...(options.waitForClones &&
      !options.resumeOnly && {
        wait_for_clones: true,
      }),
    ...(options.githubRepositories !== undefined && {
      githubRepositories: options.githubRepositories,
    }),
    ...(options.sandboxSize !== undefined && {
      sandboxSize: options.sandboxSize,
    }),
  };
  const retryDelay = options.retryDelay ?? delay;

  for (let attempt = 0; ; attempt++) {
    try {
      const sandbox = await request<CreateAgentSandboxResponse>(
        "POST",
        path,
        body,
      );
      if (
        options.resumeOnly &&
        sandbox.resumed === false &&
        sandbox.restored !== true
      )
        throw new WorkerSandboxExpiredError();
      return sandbox;
    } catch (error) {
      if (options.resumeOnly && isSandboxExpiredResponse(error))
        throw new WorkerSandboxExpiredError();
      const accessDenied = getSandboxAccessDeniedError(error);
      if (accessDenied) throw accessDenied;
      if (
        attempt >= 2 ||
        !(error instanceof ApiRequestError) ||
        !SANDBOX_CREATE_RETRY_STATUSES.has(error.status)
      ) {
        throw error;
      }
    }
    await retryDelay(1_000 * 2 ** attempt);
  }
}

export function isEnvironmentOnline(
  environment: EnvironmentConnection,
): boolean {
  return (
    environment.status !== "paused" &&
    typeof environment.connectionId === "string" &&
    environment.connectionId.length > 0 &&
    typeof environment.lastHeartbeat === "number" &&
    Date.now() - environment.lastHeartbeat < 120_000
  );
}

export function describeEnvironment(
  environment: EnvironmentConnection,
): string {
  const status =
    environment.status === "paused"
      ? "paused"
      : isEnvironmentOnline(environment)
        ? "online"
        : "offline";
  return `${environment.connectionName} (${environment.deviceId}, ${status})`;
}

export async function resolveDesktopEnvironmentConnectionId(
  list: typeof listEnvironments = listEnvironments,
): Promise<{ connectionId: string; environment: EnvironmentConnection }> {
  const response = await list({ limit: 100, onlineOnly: true });
  const matches = response.connections.filter(
    (environment) =>
      ((environment.deviceId.startsWith("desktop:") &&
        environment.listenerInstanceId?.startsWith("desktop-primary:") ===
          true) ||
        environment.listenerInstanceId?.startsWith("desktop-direct-cloud:") ===
          true) &&
      environment.organizationId !== "local" &&
      isEnvironmentOnline(environment),
  );

  if (matches.length === 0) {
    throw new Error(
      "No Desktop Local computer is online. Run `letta teleport list` and choose a connected computer by name, device ID, or connection ID. To connect a computer, run `letta server` on it.",
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple Desktop computers are online. Run \`letta teleport list\` and choose one by name, device ID, or connection ID. Matched: ${matches.map(describeEnvironment).join(", ")}`,
    );
  }

  const environment = matches[0];
  if (!environment?.connectionId) {
    throw new Error("Desktop Local has no active connection id");
  }
  return { connectionId: environment.connectionId, environment };
}

export function environmentMatchesSelector(
  environment: EnvironmentConnection,
  selector: string,
): boolean {
  return (
    environment.connectionId === selector ||
    environment.id === selector ||
    environment.deviceId === selector ||
    environment.connectionName === selector
  );
}

export class ComputerResolutionError extends Error {
  readonly httpStatus: number | undefined;

  constructor(
    public readonly code:
      | "computer_selector_empty"
      | "computer_not_found"
      | "computer_offline"
      | "computer_paused"
      | "computer_ambiguous"
      | "cloud_conversation_create_failed"
      | "cloud_sandbox_create_failed"
      | "cloud_sandbox_register_timeout"
      | "cloud_sandbox_online_timeout",
    message: string,
    cause?: unknown,
    readonly offlineDeviceId?: string,
  ) {
    super(message, { cause });
    this.name = "ComputerResolutionError";
    if (cause && typeof cause === "object" && "status" in cause) {
      const status = cause.status;
      if (
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599
      ) {
        this.httpStatus = status;
      }
    }
  }
}

export async function resolveEnvironmentConnectionId(
  selector: string,
  list: typeof listEnvironments = listEnvironments,
): Promise<{ connectionId: string; environment: EnvironmentConnection }> {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw new ComputerResolutionError(
      "computer_selector_empty",
      "Computer selector must not be empty",
    );
  }

  const response = await list({ limit: 100, includeOffline: true });
  const matches = response.connections.filter((environment) =>
    environmentMatchesSelector(environment, trimmed),
  );

  if (matches.length === 0) {
    throw new ComputerResolutionError(
      "computer_not_found",
      `Computer "${trimmed}" not found. Run \`letta computers list\` to discover available computers.`,
    );
  }

  let onlineMatches = matches.filter(isEnvironmentOnline);
  const matchedDeviceIds = new Set(
    matches.map((environment) => environment.deviceId.trim()),
  );
  const [deviceId] = matchedDeviceIds;
  if (!onlineMatches.length && matchedDeviceIds.size === 1 && deviceId) {
    onlineMatches = response.connections.filter(
      (environment) =>
        environment.deviceId.trim() === deviceId &&
        isEnvironmentOnline(environment),
    );
  }
  if (onlineMatches.length === 0) {
    if (matches.some((environment) => environment.status === "paused")) {
      throw new ComputerResolutionError(
        "computer_paused",
        `Computer "${trimmed}" is paused. Choose Connect from its menu bar menu to reconnect. Matched: ${matches.map(describeEnvironment).join(", ")}`,
      );
    }
    throw new ComputerResolutionError(
      "computer_offline",
      `Computer "${trimmed}" is offline. Matched: ${matches.map(describeEnvironment).join(", ")}`,
      undefined,
      matchedDeviceIds.size === 1 && deviceId ? deviceId : undefined,
    );
  }

  if (
    new Set(onlineMatches.map((environment) => environment.deviceId)).size > 1
  ) {
    throw new ComputerResolutionError(
      "computer_ambiguous",
      `Computer "${trimmed}" is ambiguous. Matched: ${onlineMatches.map(describeEnvironment).join(", ")}`,
    );
  }

  onlineMatches.sort(
    (a, b) =>
      Math.max(b.lastHeartbeat ?? 0, b.lastSeenAt) -
      Math.max(a.lastHeartbeat ?? 0, a.lastSeenAt),
  );
  const environment = onlineMatches[0];
  if (!environment) {
    throw new ComputerResolutionError(
      "computer_offline",
      `Computer "${trimmed}" is offline`,
    );
  }
  if (!environment.connectionId) {
    throw new Error(`Computer "${trimmed}" has no active connection id`);
  }

  return { connectionId: environment.connectionId, environment };
}

export interface ResolvedSandboxEnvironment extends EnvironmentConnection {
  sandboxId?: string;
}

const MAX_RATE_LIMIT_BACKOFF_MS = 30_000;

function parseRetryAfterMs(value: string | null | undefined): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  if (!/^[a-z]/i.test(value)) return 0;

  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? 0 : Math.max(0, retryAt - Date.now());
}

export async function resolveAgentSandboxConnectionId(
  agentId: string,
  options: CreateAgentSandboxOptions & {
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<{ connectionId: string; environment: ResolvedSandboxEnvironment }> {
  const timeoutMs = options.timeoutMs ?? 3 * 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const retryDelay = options.retryDelay ?? delay;
  let deviceId: string;
  let connectionName: string;
  let sandboxId: string;
  try {
    const sandbox = await createAgentSandbox(agentId, options);
    deviceId = sandbox.deviceId || `sandbox-${agentId}`;
    connectionName = sandbox.connectionName;
    sandboxId = sandbox.sandboxId;
  } catch (error) {
    if (
      error instanceof WorkerSandboxExpiredError ||
      error instanceof CloudSandboxAccessDeniedError
    )
      throw error;
    throw new ComputerResolutionError(
      "cloud_sandbox_create_failed",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  const deadline = Date.now() + timeoutMs;
  let lastEnvironment: EnvironmentConnection | null = null;
  let lastError: unknown = null;
  let rateLimitBackoffMs = pollIntervalMs;

  while (Date.now() < deadline) {
    let waitMs = pollIntervalMs;
    try {
      const environment = await getEnvironmentConnection(deviceId);
      rateLimitBackoffMs = pollIntervalMs;
      lastEnvironment = environment;
      if (isEnvironmentOnline(environment) && environment.connectionId) {
        return {
          connectionId: environment.connectionId,
          environment: { ...environment, sandboxId },
        };
      }
    } catch (error) {
      lastError = error;
      if (error instanceof ApiRequestError && error.status === 429) {
        rateLimitBackoffMs = Math.min(
          rateLimitBackoffMs * 2,
          MAX_RATE_LIMIT_BACKOFF_MS,
        );
        waitMs = Math.max(
          rateLimitBackoffMs,
          parseRetryAfterMs(error.headers?.get("Retry-After")),
        );
      } else {
        rateLimitBackoffMs = pollIntervalMs;
      }
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await retryDelay(Math.min(waitMs, remainingMs));
  }

  if (lastEnvironment) {
    throw new ComputerResolutionError(
      "cloud_sandbox_online_timeout",
      `Timed out waiting for cloud sandbox ${connectionName} to come online. Last status: ${describeEnvironment(lastEnvironment)}`,
      lastError,
    );
  }

  throw new ComputerResolutionError(
    "cloud_sandbox_register_timeout",
    `Timed out waiting for cloud sandbox ${connectionName} to register${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
    lastError,
  );
}

export type TeleportStatus =
  | "waiting_for_source"
  | "starting_destination"
  | "completed"
  | "failed";

export interface TeleportResponse {
  id: string;
  agentId: string;
  conversationId: string;
  sourceConnectionId: string;
  targetConnectionId: string;
  targetDeviceId: string;
  targetConnectionName: string;
  status: TeleportStatus;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export function getTeleportStatus(
  agentId: string,
  conversationId: string,
  teleportId: string,
  request: typeof apiRequest = apiRequest,
): Promise<TeleportResponse> {
  return request<TeleportResponse>(
    "GET",
    `/v1/environments/runtimes/${encodeURIComponent(agentId)}/${encodeURIComponent(conversationId)}/teleports/${encodeURIComponent(teleportId)}`,
    undefined,
    { signal: AbortSignal.timeout(5000) },
  );
}

export async function teleportToEnvironment(
  agentId: string,
  conversationId: string,
  targetConnectionId: string,
  request: typeof apiRequest = apiRequest,
): Promise<TeleportResponse> {
  return request<TeleportResponse>(
    "POST",
    `/v1/environments/runtimes/${encodeURIComponent(agentId)}/${encodeURIComponent(conversationId)}/teleport`,
    {
      targetConnectionId,
      idempotencyKey: randomUUID(),
    },
  );
}
