import type { Letta } from "@letta-ai/letta-client";
import { isRecord } from "@/utils/type-guards";

export interface UnifiedMcpClient {
  get(
    path: string,
    options?: Pick<Letta.RequestOptions, "headers" | "timeout" | "maxRetries">,
  ): Promise<unknown>;
  post(
    path: string,
    options?: Pick<Letta.RequestOptions, "timeout" | "maxRetries"> & {
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<unknown>;
  mcpServers?: {
    list(): Promise<unknown[]>;
  };
}

const MCP_ORIGINATOR_TOKEN_HEADER = "x-letta-mcp-originator-token";
const MCP_ORIGINATOR_ISOLATION_HEADER = "x-letta-mcp-originator-isolation";
const MCP_CONVERSATION_ID_HEADER = "x-letta-conversation-id";

export function mcpConversationHeaders(
  conversationId?: string,
): Record<string, string> | undefined {
  const id = conversationId?.trim();
  return id && id !== "default"
    ? { [MCP_CONVERSATION_ID_HEADER]: id }
    : undefined;
}

export interface UnifiedMcpServer {
  id: string;
  serverName: string;
  description?: string;
  serverType: string;
  target: string;
  command?: string;
  args?: string[];
  serverUrl?: string;
  cachedNumTools?: number | null;
}

export interface UnifiedMcpTool {
  id: string;
  name: string;
  title?: string;
  description?: string | null;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  execution?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  icons?: Array<Record<string, unknown>>;
}

export interface UnifiedMcpRunResult {
  status: string;
  funcReturn?: unknown;
  stdout?: unknown;
  stderr?: unknown;
}

export type UnifiedMcpSearchMode = "vector" | "fts" | "hybrid";

export interface UnifiedMcpSearchResult {
  toolId: string;
  jsonSchema: Record<string, unknown> | null;
  score: number;
}

function stringField(
  value: Record<string, unknown>,
  key: string,
): string | null {
  return typeof value[key] === "string" ? value[key] : null;
}

function recordField(
  value: Record<string, unknown>,
  ...names: string[]
): Record<string, unknown> | undefined {
  for (const name of names) {
    const field = value[name];
    if (isRecord(field)) return field;
  }
  return undefined;
}

function serverDescription(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[<>\s\p{Cc}]+/gu, " ").trim();
  return line.match(/^.{1,250}/u)?.[0].trimEnd();
}

function parseServer(
  value: unknown,
  registered: Record<string, unknown> | undefined,
): UnifiedMcpServer | null {
  if (!isRecord(value)) return null;
  const id = stringField(value, "id");
  const serverName =
    stringField(value, "server_name") ??
    (registered ? stringField(registered, "server_name") : null);
  const serverType =
    stringField(value, "mcp_server_type") ??
    (registered ? stringField(registered, "mcp_server_type") : null) ??
    "unknown";
  if (!id || !serverName) return null;

  const description = serverDescription(value.description);
  const serverUrl =
    stringField(value, "server_url") ??
    (registered ? stringField(registered, "server_url") : null) ??
    undefined;
  const command =
    stringField(value, "command") ??
    (registered ? stringField(registered, "command") : null) ??
    undefined;
  const argsValue = value.args ?? registered?.args;
  const args = Array.isArray(argsValue)
    ? argsValue.filter((item): item is string => typeof item === "string")
    : [];
  const target = serverUrl ?? [command, ...args].filter(Boolean).join(" ");
  return {
    id,
    serverName,
    ...(description ? { description } : {}),
    serverType,
    target,
    ...(typeof value.cached_num_tools === "number" ||
    value.cached_num_tools === null
      ? { cachedNumTools: value.cached_num_tools }
      : {}),
    ...(serverUrl ? { serverUrl } : {}),
    ...(command ? { command, args } : {}),
  };
}

function parseTool(value: unknown): UnifiedMcpTool | null {
  if (!isRecord(value)) return null;
  const id = stringField(value, "id");
  const name = stringField(value, "name");
  if (!id || !name) return null;

  const description = stringField(value, "description");
  const jsonSchema = isRecord(value.json_schema) ? value.json_schema : {};
  const inputSchema = isRecord(jsonSchema.parameters)
    ? jsonSchema.parameters
    : isRecord(value.args_json_schema)
      ? value.args_json_schema
      : { type: "object", properties: {} };
  const title = stringField(value, "title") ?? stringField(jsonSchema, "title");
  const outputSchema =
    recordField(value, "outputSchema", "output_schema") ??
    recordField(jsonSchema, "outputSchema", "output_schema");
  const annotations =
    recordField(value, "annotations") ?? recordField(jsonSchema, "annotations");
  const execution =
    recordField(value, "execution") ?? recordField(jsonSchema, "execution");
  const meta = recordField(value, "_meta") ?? recordField(jsonSchema, "_meta");
  const iconsValue = value.icons ?? jsonSchema.icons;
  const icons = Array.isArray(iconsValue)
    ? iconsValue.filter(isRecord)
    : undefined;
  return {
    id,
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
    ...(execution ? { execution } : {}),
    ...(meta ? { _meta: meta } : {}),
    ...(icons ? { icons } : {}),
  };
}

function parseRunResult(value: unknown): UnifiedMcpRunResult {
  if (!isRecord(value)) throw new Error("Invalid MCP tool run response");
  return {
    status: stringField(value, "status") ?? "unknown",
    funcReturn: value.func_return,
    stdout: value.stdout,
    stderr: value.stderr,
  };
}

function parseSearchResult(value: unknown): UnifiedMcpSearchResult | null {
  if (!isRecord(value) || !isRecord(value.tool)) return null;
  const toolId = stringField(value.tool, "id");
  const jsonSchema = value.tool.json_schema;
  const score = value.combined_score;
  if (
    !toolId ||
    (jsonSchema !== null && !isRecord(jsonSchema)) ||
    typeof score !== "number"
  ) {
    return null;
  }
  return { toolId, jsonSchema, score };
}

export async function withMcpTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string,
  timeoutMessage?: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                timeoutMessage ?? `${operation} timed out after ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function listUnifiedMcpServers(
  client: UnifiedMcpClient,
  agentId: string,
  timeoutMs = 10_000,
): Promise<UnifiedMcpServer[]> {
  const value = await withMcpTimeout(
    client.get(`/v1/agents/${encodeURIComponent(agentId)}/mcp-servers`, {
      timeout: timeoutMs,
      maxRetries: 0,
    }),
    timeoutMs,
    "Listing agent MCP servers",
  );
  if (!Array.isArray(value)) return [];
  const needsEnrichment = value.some(
    (item) => isRecord(item) && !stringField(item, "mcp_server_type"),
  );
  const registeredById = new Map<string, Record<string, unknown>>();
  if (needsEnrichment && client.mcpServers) {
    try {
      const registered = await withMcpTimeout(
        client.mcpServers.list(),
        timeoutMs,
        "Listing registered MCP servers",
      );
      for (const item of registered) {
        if (!isRecord(item)) continue;
        const id = stringField(item, "id");
        if (id) registeredById.set(id, item);
      }
    } catch {}
  }
  return value
    .map((item) => {
      const registered = isRecord(item)
        ? registeredById.get(stringField(item, "id") ?? "")
        : undefined;
      return parseServer(item, registered);
    })
    .filter((server) => server !== null);
}

export async function listUnifiedMcpTools(
  client: UnifiedMcpClient,
  agentId: string,
  mcpServerId: string,
  timeoutMs = 10_000,
): Promise<UnifiedMcpTool[]> {
  const value = await withMcpTimeout(
    client.get(
      `/v1/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(mcpServerId)}/tools`,
    ),
    timeoutMs,
    "Listing agent MCP server tools",
  );
  if (!Array.isArray(value)) return [];
  return value.map(parseTool).filter((tool) => tool !== null);
}

export async function searchUnifiedMcpTools(params: {
  client: Pick<UnifiedMcpClient, "post">;
  agentId: string;
  query: string;
  searchMode: UnifiedMcpSearchMode;
  limit: number;
  timeoutMs?: number;
}): Promise<UnifiedMcpSearchResult[]> {
  const value = await withMcpTimeout(
    params.client.post(
      `/v1/agents/${encodeURIComponent(params.agentId)}/mcp-servers/tools/search`,
      {
        body: {
          query: params.query,
          search_mode: params.searchMode,
          limit: params.limit,
        },
      },
    ),
    params.timeoutMs ?? 60_000,
    "Searching agent MCP tools",
  );
  if (!Array.isArray(value)) {
    throw new Error("Invalid MCP tool search response");
  }
  const results: UnifiedMcpSearchResult[] = [];
  for (const item of value) {
    const result = parseSearchResult(item);
    if (!result) throw new Error("Invalid MCP tool search result");
    results.push(result);
  }
  return results;
}

export async function runUnifiedMcpTool(params: {
  client: UnifiedMcpClient;
  agentId: string;
  mcpServerId: string;
  toolId: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
  originatorToken?: string;
  conversationId?: string;
}): Promise<UnifiedMcpRunResult> {
  let headers = mcpConversationHeaders(params.conversationId);
  if (params.originatorToken) {
    headers = {
      ...headers,
      [MCP_ORIGINATOR_TOKEN_HEADER]: params.originatorToken,
      [MCP_ORIGINATOR_ISOLATION_HEADER]: "1",
    };
  }
  const value = await withMcpTimeout(
    params.client.post(
      `/v1/agents/${encodeURIComponent(params.agentId)}/mcp-servers/${encodeURIComponent(params.mcpServerId)}/tools/${encodeURIComponent(params.toolId)}/run`,
      {
        body: { args: params.args },
        ...(headers ? { headers } : {}),
      },
    ),
    params.timeoutMs ?? 60_000,
    "Running agent MCP tool",
    `MCP tool call hit the cloud server's ${(params.timeoutMs ?? 60_000) / 1000}-second limit; the MCP server may still be processing the request. Retry with a smaller or more selective request, or set the tool's own timeout argument below ${(params.timeoutMs ?? 60_000) / 1000} seconds if it has one.`,
  );
  return parseRunResult(value);
}
