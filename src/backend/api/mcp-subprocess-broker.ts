import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { APIError } from "@letta-ai/letta-client";
import { isRecord } from "@/utils/type-guards";
import { getClient } from "./client";
import {
  CLOUD_TOOL_LIST_PATH,
  type CloudToolCatalogs,
  getCloudToolCatalog,
} from "./cloud-tool-catalog-cache";
import {
  callMcpSubprocessTool,
  type McpSubprocessCatalogs,
} from "./mcp-subprocess-catalog";
import {
  BROKER_CALL_PATH,
  BROKER_PATH,
  type BrokerRequest,
  type BrokerResponse,
  createMcpSubprocessBrokerClient,
  MCP_SUBPROCESS_BROKER_KEY_ENV,
  MCP_SUBPROCESS_BROKER_SOCKET_ENV,
  TCP_RENDEZVOUS_PREFIX,
} from "./mcp-subprocess-client";
import { mcpConversationHeaders, type UnifiedMcpClient } from "./unified-mcp";

const MCP_ORIGINATOR_TOKEN_HEADER = "x-letta-mcp-originator-token";
const MCP_ORIGINATOR_ISOLATION_HEADER = "x-letta-mcp-originator-isolation";
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const GOOGLE_WORKSPACE_TOKEN_PATH =
  "/v1/integrations/google-workspace/access-token";
const sharedCatalogs: McpSubprocessCatalogs = new Map();
const sharedCloudToolCatalogs: CloudToolCatalogs = new Map();

type McpBrokerScope = {
  agentId: string;
  originatorToken?: string;
  conversationId?: string;
};

type ParsedMcpRequest = {
  agentId: string | null;
  path: string;
  toolRun?: true;
};

type BrokerUpstreamClient = {
  get(
    path: string,
    options?: { headers?: Record<string, string> },
  ): Promise<unknown>;
  post(
    path: string,
    options?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<unknown>;
};

export interface McpSubprocessBroker {
  env: Record<string, string>;
  redactions: Record<string, string>;
  close(): void;
}

function socketPath(): string {
  const nonce = randomBytes(16).toString("hex");
  const extension = process.platform === "win32" ? "port" : "sock";
  return path.join(tmpdir(), `letta-mcp-${process.pid}-${nonce}.${extension}`);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function originatorHeaders(
  token: string | undefined,
): Record<string, string> | undefined {
  return token
    ? {
        [MCP_ORIGINATOR_TOKEN_HEADER]: token,
        [MCP_ORIGINATOR_ISOLATION_HEADER]: "1",
      }
    : undefined;
}

function decodeCanonicalSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return null;
    }
    return encodeURIComponent(decoded) === segment ? decoded : null;
  } catch {
    return null;
  }
}

function parseMcpRequest(
  method: BrokerRequest["method"],
  requestPath: string,
): ParsedMcpRequest | null {
  if (requestPath.includes("?") || requestPath.includes("#")) return null;
  if (
    method === "POST" &&
    (requestPath === CLOUD_TOOL_LIST_PATH ||
      requestPath === "/v1/subagent-tools/call")
  ) {
    return { agentId: null, path: requestPath };
  }
  const parts = requestPath.split("/");
  if (
    parts[0] !== "" ||
    parts[1] !== "v1" ||
    parts[2] !== "agents" ||
    parts[4] !== "mcp-servers"
  ) {
    return null;
  }
  const agentId = parts[3] ? decodeCanonicalSegment(parts[3]) : null;
  if (!agentId) return null;

  if (method === "GET" && parts.length === 5) {
    return {
      agentId,
      path: `/v1/agents/${encodeURIComponent(agentId)}/mcp-servers`,
    };
  }
  if (method === "GET" && parts.length === 7 && parts[6] === "tools") {
    const serverId = parts[5] ? decodeCanonicalSegment(parts[5]) : null;
    if (!serverId) return null;
    return {
      agentId,
      path: `/v1/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(serverId)}/tools`,
    };
  }
  if (
    method === "POST" &&
    parts.length === 7 &&
    parts[5] === "tools" &&
    parts[6] === "search"
  ) {
    return {
      agentId,
      path: `/v1/agents/${encodeURIComponent(agentId)}/mcp-servers/tools/search`,
    };
  }
  if (
    method === "POST" &&
    parts.length === 9 &&
    parts[6] === "tools" &&
    parts[8] === "run"
  ) {
    const serverId = parts[5] ? decodeCanonicalSegment(parts[5]) : null;
    const toolId = parts[7] ? decodeCanonicalSegment(parts[7]) : null;
    if (!serverId || !toolId) return null;
    return {
      agentId,
      path: `/v1/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolId)}/run`,
      toolRun: true,
    };
  }
  return null;
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: BrokerResponse,
): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

export function createMcpSubprocessBroker(options: {
  agentId: string;
  catalogs?: McpSubprocessCatalogs;
  cloudToolCatalogs?: CloudToolCatalogs;
  getAllowedAgentIds?: () => Promise<ReadonlySet<string>>;
  getInheritedAgentId?: (agentId: string) => Promise<string | undefined>;
  getScope: () => McpBrokerScope | null | Promise<McpBrokerScope | null>;
  getGoogleWorkspaceOriginatorToken?: () => Promise<string | undefined>;
  getClient: () => Promise<BrokerUpstreamClient>;
}): McpSubprocessBroker {
  const socket = socketPath();
  const endpoint =
    process.platform === "win32" ? `${TCP_RENDEZVOUS_PREFIX}${socket}` : socket;
  const key = randomBytes(32).toString("hex");
  const connections = new Set<Socket>();
  let allowedAgentIds: Promise<ReadonlySet<string>> | undefined;
  const resolveAllowedAgentIds = () => {
    if (!allowedAgentIds) {
      allowedAgentIds = options.getAllowedAgentIds
        ? options.getAllowedAgentIds()
        : Promise.resolve(new Set([options.agentId]));
    }
    return allowedAgentIds;
  };
  let closed = false;
  const catalogs = options.catalogs ?? sharedCatalogs;
  const cloudToolCatalogs =
    options.cloudToolCatalogs ?? sharedCloudToolCatalogs;
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const googleWorkspace = request.url === GOOGLE_WORKSPACE_TOKEN_PATH;
        const callByName = request.url === BROKER_CALL_PATH;
        if (
          request.method !== "POST" ||
          (!googleWorkspace && !callByName && request.url !== BROKER_PATH)
        ) {
          sendJson(response, 404, { ok: false, error: "Not found" });
          return;
        }
        const authorization = request.headers.authorization;
        if (
          typeof authorization !== "string" ||
          !authorization.startsWith("Bearer ") ||
          !safeEqual(authorization.slice("Bearer ".length), key)
        ) {
          sendJson(response, 403, { ok: false, error: "Forbidden" });
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MAX_REQUEST_BYTES) {
            sendJson(response, 413, {
              ok: false,
              error: "MCP broker request is too large",
            });
            request.destroy();
            return;
          }
          chunks.push(buffer);
        }

        if (googleWorkspace) {
          let body: {
            agent_id?: unknown;
            account_id?: unknown;
            account_email?: unknown;
          } | null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            sendJson(response, 400, { ok: false, error: "Invalid JSON" });
            return;
          }
          if (body?.agent_id !== options.agentId) {
            sendJson(response, 403, { ok: false, error: "Forbidden" });
            return;
          }
          const client = await options.getClient();
          const headers = originatorHeaders(
            await options.getGoogleWorkspaceOriginatorToken?.(),
          );
          if (closed) {
            sendJson(response, 403, { ok: false, error: "Forbidden" });
            return;
          }
          try {
            const value = await client.post(GOOGLE_WORKSPACE_TOKEN_PATH, {
              body: {
                agent_id: options.agentId,
                account_id: body.account_id,
                account_email: body.account_email,
              },
              ...(headers ? { headers } : {}),
            });
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(value));
          } catch (error) {
            if (!(error instanceof APIError) || !error.status) throw error;
            response.writeHead(error.status, {
              "content-type": "application/json",
            });
            response.end(
              JSON.stringify(
                error.error ?? { message: "Token request failed" },
              ),
            );
          }
          return;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          sendJson(response, 400, {
            ok: false,
            error: "Invalid MCP broker request",
          });
          return;
        }
        if (!isRecord(payload)) {
          sendJson(response, 400, {
            ok: false,
            error: "Invalid MCP broker request",
          });
          return;
        }
        const call =
          callByName &&
          typeof payload.agentId === "string" &&
          typeof payload.toolName === "string" &&
          typeof payload.hosted === "boolean" &&
          typeof payload.inherit === "boolean" &&
          isRecord(payload.args)
            ? {
                agentId: payload.agentId,
                toolName: payload.toolName,
                hosted: payload.hosted,
                inherit: payload.inherit,
                args: payload.args,
              }
            : null;
        const method = payload.method;
        if (
          callByName
            ? !call
            : (method !== "GET" && method !== "POST") ||
              typeof payload.path !== "string"
        ) {
          sendJson(response, 400, {
            ok: false,
            error: "Invalid MCP broker request",
          });
          return;
        }
        const parsed = call
          ? parseMcpRequest(
              "GET",
              `/v1/agents/${encodeURIComponent(call.agentId)}/mcp-servers`,
            )
          : (method === "GET" || method === "POST") &&
              typeof payload.path === "string"
            ? parseMcpRequest(method, payload.path)
            : null;
        const [initialScope, allowedAgents] = await Promise.all([
          options.getScope(),
          resolveAllowedAgentIds(),
        ]);
        if (
          closed ||
          !parsed ||
          !initialScope ||
          initialScope.agentId !== options.agentId
        ) {
          sendJson(response, 403, { ok: false, error: "Forbidden" });
          return;
        }

        const agentId = call?.inherit
          ? await options.getInheritedAgentId?.(call.agentId)
          : parsed.agentId;
        if (agentId === undefined) {
          sendJson(response, 200, { ok: true, value: null });
          return;
        }
        if (agentId !== null && !allowedAgents.has(agentId)) {
          sendJson(response, 403, { ok: false, error: "Forbidden" });
          return;
        }

        const client = await options.getClient();
        const scope = await options.getScope();
        if (closed) {
          response.destroy();
          return;
        }
        if (!scope || scope.agentId !== options.agentId) {
          sendJson(response, 403, { ok: false, error: "Forbidden" });
          return;
        }
        const headers = originatorHeaders(scope.originatorToken);
        if (parsed.path === CLOUD_TOOL_LIST_PATH) {
          const result = await getCloudToolCatalog(
            cloudToolCatalogs,
            [options.agentId],
            scope.originatorToken,
            () =>
              client.post(parsed.path, {
                body: {},
                ...(headers && { headers }),
              }),
          );
          if (closed) {
            response.destroy();
            return;
          }
          if (result.status === 403) {
            sendJson(response, 403, { ok: false, error: "Forbidden" });
          } else {
            sendJson(response, 200, { ok: true, value: result.value });
          }
          return;
        }
        const conversationHeaders = parsed.toolRun
          ? mcpConversationHeaders(scope.conversationId)
          : undefined;
        const value =
          call && agentId !== null
            ? await callMcpSubprocessTool({
                catalogs,
                call: { ...call, agentId },
                originatorToken: scope.originatorToken,
                conversationId: scope.conversationId,
                client: {
                  get: (requestPath) => {
                    if (!parseMcpRequest("GET", requestPath))
                      throw new Error("Invalid MCP path");
                    return client.get(
                      requestPath,
                      ...(headers ? [{ headers }] : []),
                    );
                  },
                  post: async (requestPath, postOptions) => {
                    const currentScope = await options.getScope();
                    if (
                      closed ||
                      currentScope?.agentId !== options.agentId ||
                      currentScope.originatorToken !== scope.originatorToken ||
                      !parseMcpRequest("POST", requestPath)
                    ) {
                      throw new Error("Invalid MCP call scope");
                    }
                    return client.post(requestPath, {
                      ...postOptions,
                      ...(headers
                        ? { headers: { ...postOptions?.headers, ...headers } }
                        : {}),
                    });
                  },
                },
              })
            : method === "GET"
              ? await client.get(parsed.path, ...(headers ? [{ headers }] : []))
              : await client.post(parsed.path, {
                  ...(payload.body !== undefined ? { body: payload.body } : {}),
                  ...(headers || conversationHeaders
                    ? { headers: { ...headers, ...conversationHeaders } }
                    : {}),
                });
        sendJson(response, 200, { ok: true, value });
      })().catch(() => {
        if (closed) {
          response.destroy();
          return;
        }
        if (!response.headersSent) {
          sendJson(response, 500, {
            ok: false,
            error: "MCP broker request failed",
          });
        } else {
          response.destroy();
        }
      });
    },
  );

  server.on("error", () => {});
  server.on("connection", (connection: Socket) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
  });
  server.on("listening", async () => {
    if (closed) {
      server.close();
      return;
    }
    if (process.platform === "win32") {
      const address = server.address();
      if (address && typeof address === "object") {
        try {
          await writeFile(socket, String(address.port), {
            encoding: "utf8",
            flag: "wx",
            mode: 0o600,
          });
          if (closed) await rm(socket, { force: true });
        } catch {
          server.close();
        }
      }
    } else {
      try {
        await chmod(socket, 0o600);
      } catch {}
    }
  });
  if (process.platform === "win32") {
    server.listen(0, "127.0.0.1");
  } else {
    server.listen(socket);
  }
  return {
    env: {
      [MCP_SUBPROCESS_BROKER_SOCKET_ENV]: endpoint,
      [MCP_SUBPROCESS_BROKER_KEY_ENV]: key,
      ...(options.getGoogleWorkspaceOriginatorToken &&
      process.platform !== "win32"
        ? {
            LETTA_GOOGLE_WORKSPACE_BROKER_URL: `http://localhost${GOOGLE_WORKSPACE_TOKEN_PATH}`,
          }
        : {}),
    },
    redactions: {
      [MCP_SUBPROCESS_BROKER_SOCKET_ENV]: endpoint,
      [MCP_SUBPROCESS_BROKER_KEY_ENV]: key,
    },
    close() {
      if (closed) return;
      closed = true;
      for (const connection of connections) connection.destroy();
      connections.clear();
      try {
        server.close();
      } catch {}
      void rm(socket, { force: true }).catch(() => {});
    },
  };
}

export async function getMcpSubprocessBrokerClientOrDefault(
  env: NodeJS.ProcessEnv,
): Promise<UnifiedMcpClient> {
  return (
    createMcpSubprocessBrokerClient(env) ??
    ((await getClient()) as UnifiedMcpClient)
  );
}
