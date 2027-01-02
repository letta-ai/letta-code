import { createHash } from "node:crypto";
import { getDesktopAccessToken } from "@/auth/desktop-credentials";
import {
  type BlockedCommand,
  parseBlockedCommands,
  updateCommandPolicy,
} from "@/permissions/org-command-policy";
import {
  type BlockedPath,
  parseBlockedPaths,
  updateFilePolicy,
} from "@/permissions/org-file-policy";
import { getSelfUpdateStatus } from "@/updater/auto-update";
import { getMachineMetadata } from "@/utils/machine-metadata";
import { isRecord } from "@/utils/type-guards";
import { getVersion } from "@/version.ts";
import { getClientAppVersion } from "./listener/identity";
import { SUPPORTED_REMOTE_COMMANDS } from "./listener/listener-constants";

export interface RegisterResult {
  filePolicy?: { blockedPaths: BlockedPath[] };
  commandPolicy?: { blockedCommands: BlockedCommand[] };
  connectionId: string;
  wsUrl: string;
  supportsSplitStatusChannels: boolean;
  supportsPairedListenerGenerations: boolean;
}

export interface CredentialBootstrap {
  refreshToken: string;
  expiresIn: number;
}

export interface RegisterOptions {
  serverUrl: string;
  apiKey: string;
  deviceId: string;
  connectionName: string;
  listenerInstanceId?: string;
  registrationSource?: "embedded-terminal";
  onCredentialBootstrap?: (bootstrap: CredentialBootstrap) => Promise<void>;
}

export function deriveListenerInstanceId(
  surface: "server" | "listen",
  connectionName: string,
): string {
  const nameHash = createHash("sha256")
    .update(connectionName)
    .digest("hex")
    .slice(0, 16);
  return `${surface}-${nameHash}`;
}

type FetchImpl = typeof fetch;

export class RegistrationError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs?: number;
  readonly errorCode?: "CLIENT_UPDATE_REQUIRED";
  constructor(
    message: string,
    statusCode: number,
    retryAfterMs?: number,
    errorCode?: RegistrationError["errorCode"],
  ) {
    super(message);
    this.name = "RegistrationError";
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
    this.errorCode = errorCode;
  }
}

function isTransientRegistrationError(error: unknown): boolean {
  if (error instanceof RegistrationError) {
    return (
      error.statusCode === 0 ||
      error.statusCode === 429 ||
      error.statusCode >= 500
    );
  }
  return true;
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return undefined;
}

const REGISTER_ATTEMPT_TIMEOUT_MS = 15_000;

export async function registerWithCloud(
  opts: RegisterOptions,
  fetchImpl: FetchImpl = fetch,
  attemptTimeoutMs = REGISTER_ATTEMPT_TIMEOUT_MS,
): Promise<RegisterResult> {
  const clientAppVersion = getClientAppVersion();
  const registerUrl = `${opts.serverUrl}/v1/environments/register`;

  const signal = AbortSignal.timeout(attemptTimeoutMs);
  const timeoutError = () =>
    new RegistrationError(
      `Registration timed out after ${attemptTimeoutMs}ms`,
      0,
    );

  const response = await fetchImpl(registerUrl, {
    signal,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getDesktopAccessToken() ?? opts.apiKey}`,
      "X-Letta-Source": "letta-code",
      ...(clientAppVersion && {
        "X-Letta-Client-App-Version": clientAppVersion,
      }),
    },
    body: JSON.stringify({
      deviceId: opts.deviceId,
      ...(opts.listenerInstanceId
        ? { listenerInstanceId: opts.listenerInstanceId }
        : {}),
      connectionName: opts.connectionName,
      metadata: {
        registrationSource: opts.registrationSource,
        lettaCodeVersion: getVersion(),
        ...(clientAppVersion && { clientAppVersion }),
        os: process.platform,
        nodeVersion: process.version,
        machine: await getMachineMetadata(),
        environmentMessageProtocol: "v2-input",
        supportsPairedListenerGenerations: true,
        supported_commands: SUPPORTED_REMOTE_COMMANDS,
        launch_subagent_notify_caller: true,
        launch_subagent_reasoning_effort: true,
        subagent_message: true,
        subagent_message_persist_status: true,
        subagent_file_paths: true,
        external_fork_context: true,
        worker_persists_status: true,
        supportsComputerLinkCredentialBootstrap: opts.onCredentialBootstrap
          ? true
          : undefined,
        self_update: getSelfUpdateStatus(),
      },
    }),
  }).catch((fetchError: unknown) => {
    if (signal.aborted) throw timeoutError();
    const msg =
      fetchError instanceof Error ? fetchError.message : String(fetchError);
    throw new RegistrationError(`Network error: ${msg}`, 0);
  });

  if (!response.ok) {
    let errorCode: RegistrationError["errorCode"];
    let detail = `HTTP ${response.status}`;
    const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"));
    const text = await response.text().catch(() => "");
    if (text) {
      try {
        const parsed = JSON.parse(text) as {
          error?: string;
          errorCode?: string;
          code?: string;
          message?: string;
        };
        const code = parsed.errorCode ?? parsed.code ?? parsed.error;
        if (response.status === 403 && code === "CLIENT_UPDATE_REQUIRED") {
          errorCode = code;
          detail += `: ${code}`;
          const message = parsed.message ?? parsed.error;
          if (message && message !== code) detail += `: ${message}`;
        } else if (parsed.message) {
          detail = parsed.message;
        } else if (parsed.error) {
          detail = `HTTP ${response.status}: ${parsed.error}`;
          if (parsed.errorCode) {
            detail += ` (${parsed.errorCode})`;
          }
        } else {
          detail += `: ${text.slice(0, 200)}`;
        }
      } catch {
        detail += `: ${text.slice(0, 200)}`;
      }
    }
    throw new RegistrationError(
      detail,
      response.status,
      retryAfterMs,
      errorCode,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (signal.aborted) throw timeoutError();
    throw new RegistrationError(
      "Server returned non-JSON response — is the server running?",
      response.status,
    );
  }

  const result = body as Record<string, unknown>;
  if (
    typeof result.connectionId !== "string" ||
    typeof result.wsUrl !== "string"
  ) {
    throw new RegistrationError(
      "Server returned unexpected response shape (missing connectionId or wsUrl)",
      response.status,
    );
  }

  if (result.credentialBootstrap !== undefined) {
    const bootstrap = result.credentialBootstrap as Record<string, unknown>;
    if (
      !bootstrap ||
      typeof bootstrap !== "object" ||
      typeof bootstrap.refreshToken !== "string" ||
      typeof bootstrap.expiresIn !== "number"
    ) {
      throw new RegistrationError(
        "Server returned unexpected credential bootstrap shape",
        response.status,
      );
    }
    await opts.onCredentialBootstrap?.({
      refreshToken: bootstrap.refreshToken,
      expiresIn: bootstrap.expiresIn,
    });
  }

  let commandPolicy: RegisterResult["commandPolicy"];
  if (result.commandPolicy !== undefined) {
    const entries =
      isRecord(result.commandPolicy) &&
      parseBlockedCommands(result.commandPolicy.blockedCommands);
    if (!entries)
      throw new RegistrationError(
        "Invalid organization command policy",
        response.status,
      );
    await updateCommandPolicy(entries);
    commandPolicy = { blockedCommands: entries };
  }

  let filePolicy: RegisterResult["filePolicy"];
  if (result.filePolicy !== undefined) {
    const entries =
      isRecord(result.filePolicy) &&
      parseBlockedPaths(result.filePolicy.blockedPaths);
    if (!entries)
      throw new RegistrationError(
        "Invalid organization file policy",
        response.status,
      );
    await updateFilePolicy(entries);
    filePolicy = { blockedPaths: entries };
  }

  return {
    ...(filePolicy && { filePolicy }),
    ...(commandPolicy && { commandPolicy }),
    connectionId: result.connectionId,
    wsUrl: result.wsUrl,
    supportsSplitStatusChannels: result.supportsSplitStatusChannels === true,
    supportsPairedListenerGenerations:
      result.supportsPairedListenerGenerations === true,
  };
}

const REGISTER_INITIAL_DELAY_MS = 1_000;
const REGISTER_MAX_DELAY_MS = 30_000;
const REGISTER_MAX_DURATION_MS = 2 * 60 * 1_000;
const REGISTER_MAX_JITTER_MS = 1_000;
const REGISTER_JITTER_RATIO = 0.25;

export interface RegisterRetryCallbacks {
  onRetry?: (attempt: number, delayMs: number, error: Error) => void;
  maxDurationMs?: number;
  attemptTimeoutMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  fetchImpl?: FetchImpl;
  random?: () => number;
}

export async function registerWithCloudRetry(
  opts: RegisterOptions,
  callbacks?: RegisterRetryCallbacks,
): Promise<RegisterResult> {
  const deadline =
    Date.now() + (callbacks?.maxDurationMs ?? REGISTER_MAX_DURATION_MS);
  const attemptTimeoutMs =
    callbacks?.attemptTimeoutMs ?? REGISTER_ATTEMPT_TIMEOUT_MS;
  const sleep =
    callbacks?.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  let attempt = 0;

  for (;;) {
    try {
      return await registerWithCloud(
        opts,
        callbacks?.fetchImpl,
        Math.min(attemptTimeoutMs, Math.max(0, deadline - Date.now())),
      );
    } catch (error) {
      if (!isTransientRegistrationError(error)) {
        throw error;
      }

      attempt++;
      const backoffDelay = Math.min(
        REGISTER_INITIAL_DELAY_MS * 2 ** (attempt - 1),
        REGISTER_MAX_DELAY_MS,
      );
      const delay =
        error instanceof RegistrationError && error.retryAfterMs !== undefined
          ? Math.max(error.retryAfterMs, backoffDelay)
          : backoffDelay;
      const jitterWindow = Math.min(
        REGISTER_MAX_JITTER_MS,
        Math.floor(delay * REGISTER_JITTER_RATIO),
      );
      const jitter =
        jitterWindow > 0
          ? Math.floor((callbacks?.random ?? Math.random)() * jitterWindow)
          : 0;
      const retryDelay = delay + jitter;
      if (Date.now() + retryDelay >= deadline) throw error;

      if (error instanceof Error) {
        callbacks?.onRetry?.(attempt, retryDelay, error);
      }

      await sleep(retryDelay);
      if (Date.now() >= deadline) throw error;
    }
  }
}
