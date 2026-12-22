import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { actingUserRequestOptions } from "@/agent/acting-user";
import { isSandboxExpiredResponse } from "@/backend/api/environments";
import { getLettaCodeHeaders } from "@/backend/api/http-headers";
import {
  type ApiRequestConfig,
  ApiRequestError,
  getApiRequestConfig,
} from "@/backend/api/request";

export interface ConversationSandbox {
  sandboxId: string;
  deviceId: string;
  connectionName: string;
  conversationId?: string;
  resumed?: boolean;
}

export interface SandboxFileMetadata {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface SandboxFilesApiDeps {
  fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  getConfig: () => Promise<ApiRequestConfig>;
  retryDelay?: (ms: number) => Promise<void>;
}

const defaultDeps: SandboxFilesApiDeps = {
  fetch: globalThis.fetch,
  getConfig: getApiRequestConfig,
};

async function throwResponseError(response: Response): Promise<never> {
  const text = await response.text();
  throw new ApiRequestError(
    `API error (${response.status}): ${text}`,
    response.status,
    text,
  );
}

async function prepareRequest(
  path: string,
  { actingUserId, ...init }: RequestInit & { actingUserId?: string | null },
  deps: SandboxFilesApiDeps,
) {
  const config = await deps.getConfig();
  const headers = new Headers(getLettaCodeHeaders(config.apiKey, actingUserId));
  new Headers(init.headers).forEach((value, key) => {
    headers.set(key, value);
  });
  if (init.body instanceof FormData) {
    headers.delete("Content-Type");
  }
  const url = new URL(path, config.baseUrl);
  return async (body = init.body) => {
    const response = await deps.fetch(url, { ...init, headers, body });
    if (!response.ok) await throwResponseError(response);
    return response;
  };
}

async function request(
  path: string,
  init: RequestInit & { actingUserId?: string | null },
  deps: SandboxFilesApiDeps,
): Promise<Response> {
  const send = await prepareRequest(path, init, deps);
  return send();
}

export class ConversationSandboxUnavailableError extends Error {
  constructor() {
    super(
      "The conversation sandbox has expired or does not exist; nothing was downloaded",
    );
  }
}

export async function ensureConversationSandbox(
  agentId: string,
  conversationId: string,
  options: { resumeOnly?: boolean } = {},
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<ConversationSandbox> {
  const { resumeOnly = false } = options;
  let sandbox: ConversationSandbox;
  try {
    const response = await request(
      `/v1/agents/${encodeURIComponent(agentId)}/sandboxes`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(conversationId !== "default" && { conversationId }),
          ...(resumeOnly && { resumeOnly: true }),
        }),
      },
      deps,
    );
    sandbox = (await response.json()) as ConversationSandbox;
  } catch (error) {
    if (resumeOnly && isSandboxExpiredResponse(error))
      throw new ConversationSandboxUnavailableError();
    throw error;
  }
  if (resumeOnly && sandbox.resumed === false)
    throw new ConversationSandboxUnavailableError();
  return sandbox;
}

export async function uploadFileToSandbox(
  sandboxId: string,
  file: { blob: Blob; name: string },
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<{ files: SandboxFileMetadata[] }> {
  const form = new FormData();
  form.append("file", file.blob, file.name);
  const response = await request(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files`,
    {
      method: "POST",
      body: form,
    },
    deps,
  );
  return (await response.json()) as { files: SandboxFileMetadata[] };
}

export interface AgentFileDestination {
  agentId?: string;
  conversationId: string;
  computer?: string;
  sandboxId?: string;
  actingUserId?: string | null;
}

const UPLOAD_RETRY_STATUSES = new Set([502, 503, 504, 520, 522, 523, 524]);

function isRetryableUploadError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  if (error instanceof ApiRequestError)
    return UPLOAD_RETRY_STATUSES.has(error.status);
  return (
    error instanceof TypeError ||
    ("code" in error &&
      /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ConnectionClosed)$/.test(
        String(error.code),
      ))
  );
}

export async function uploadAgentFiles(
  destination: AgentFileDestination,
  form: FormData,
  signal?: AbortSignal,
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<{
  files: Array<{ path: string; name: string }>;
  device_id?: string;
}> {
  const query = new URLSearchParams();
  if (destination.agentId) query.set("agent_id", destination.agentId);
  if (destination.computer) query.set("computer", destination.computer);
  const path = destination.sandboxId
    ? `/v1/sandboxes/${encodeURIComponent(destination.sandboxId)}/files`
    : `/v1/conversations/${encodeURIComponent(destination.conversationId)}/files?${query}`;
  const { getRuntimeActingUserAttribution } = await import("@/runtime-context");
  const { actingUserId = getRuntimeActingUserAttribution() } = destination;
  signal?.throwIfAborted();
  const send = await prepareRequest(
    path,
    {
      method: "POST",
      body: form,
      signal,
      ...actingUserRequestOptions(actingUserId),
    },
    deps,
  );
  const entries: [string, string | File][] = Array.from(form.entries());
  const retryDelay =
    deps.retryDelay ?? ((ms) => delay(ms, undefined, { signal }));
  let response: Response;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const body = new FormData();
    for (const [key, value] of entries) {
      if (typeof value === "string") body.append(key, value);
      else body.append(key, value, value.name);
    }
    try {
      response = await send(body);
      break;
    } catch (error) {
      if (attempt >= 2 || signal?.aborted || !isRetryableUploadError(error))
        throw error;
      await retryDelay(500 * 2 ** attempt);
    }
  }
  const receipt = z
    .object({
      files: z.array(
        z.object({ path: z.string().min(1), name: z.string().min(1) }),
      ),
      device_id: z.string().min(1).optional(),
    })
    .safeParse(await response.json());
  if (!receipt.success || (!destination.sandboxId && !receipt.data.device_id))
    throw new Error(
      "Server does not support preparing files on the recipient computer",
    );
  return receipt.data;
}

export interface SandboxDesktopSession {
  viewerUrl?: string;
  url: string;
  protocols?: string[];
  expiresAt: string;
}

export interface SandboxExposure {
  url: string;
  port: number;
  expiresAt: string;
  private?: boolean;
}

export type SandboxExposureExpiry =
  | { expiresInSeconds: number }
  | { extendBySeconds: number };

export interface SandboxExposureOptions {
  public?: boolean;
  sandboxId?: string;
}

export async function createSandboxExposure(
  port: number,
  expiry: SandboxExposureExpiry,
  options: SandboxExposureOptions = {},
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<SandboxExposure> {
  const response = await request(
    "/v1/sandbox-exposures",
    {
      method: "POST",
      body: JSON.stringify({ port, ...expiry, ...options }),
      headers: { "Content-Type": "application/json" },
    },
    deps,
  );
  return (await response.json()) as SandboxExposure;
}

export async function createSandboxDesktopSession(
  sandboxId: string,
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<SandboxDesktopSession> {
  const response = await request(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}/desktop-session`,
    {
      method: "POST",
      body: JSON.stringify({ websocketProtocolAuth: true }),
      headers: { "Content-Type": "application/json" },
    },
    deps,
  );
  return (await response.json()) as SandboxDesktopSession;
}

export async function downloadFileFromSandbox(
  sandboxId: string,
  path: string,
  deps: SandboxFilesApiDeps = defaultDeps,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ path });
  const response = await request(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?${query}`,
    { method: "GET" },
    deps,
  );
  return new Uint8Array(await response.arrayBuffer());
}
