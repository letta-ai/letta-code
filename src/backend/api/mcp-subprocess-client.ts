import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { UnifiedMcpClient } from "./unified-mcp";

export const MCP_SUBPROCESS_BROKER_SOCKET_ENV =
  "LETTA_MCP_SUBPROCESS_BROKER_SOCKET";
export const MCP_SUBPROCESS_BROKER_KEY_ENV = "LETTA_MCP_SUBPROCESS_BROKER_KEY";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const BROKER_PATH = "/mcp";
export const TCP_RENDEZVOUS_PREFIX = "tcp-file:";

export type BrokerRequest = {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
};

export const BROKER_CALL_PATH = "/mcp/call";

export interface BrokerToolCall {
  agentId: string;
  toolName: string;
  args: Record<string, unknown>;
  hosted: boolean;
  inherit: boolean;
}

export type BrokerResponse =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

async function brokerRequestTarget(
  endpoint: string,
): Promise<{ socketPath: string } | { host: string; port: number }> {
  if (!endpoint.startsWith(TCP_RENDEZVOUS_PREFIX)) {
    return { socketPath: endpoint };
  }
  const rendezvousPath = endpoint.slice(TCP_RENDEZVOUS_PREFIX.length);
  const value = (await readFile(rendezvousPath, "utf8")).trim();
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw Object.assign(new Error("MCP broker is starting"), {
      code: "EAGAIN",
    });
  }
  return { host: "127.0.0.1", port };
}

async function requestBroker(
  endpoint: string,
  key: string,
  payload: BrokerRequest | BrokerToolCall,
  path: string,
): Promise<unknown> {
  const body = JSON.stringify(payload);
  const target = await brokerRequestTarget(endpoint);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        ...target,
        path,
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error("MCP broker response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          let parsed: BrokerResponse;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            reject(new Error("Invalid MCP broker response"));
            return;
          }
          if (path === BROKER_CALL_PATH && response.statusCode === 404) {
            resolve(null);
            return;
          }
          if (!parsed.ok) {
            reject(new Error(parsed.error));
            return;
          }
          resolve(parsed.value);
        });
        response.on("error", reject);
        response.on("aborted", () => reject(new Error("MCP broker aborted")));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

async function requestBrokerWithStartupRetry(
  endpoint: string,
  key: string,
  payload: BrokerRequest | BrokerToolCall,
  path: string,
): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await requestBroker(endpoint, key, payload, path);
    } catch (error) {
      lastError = error;
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      if (code !== "ENOENT" && code !== "ECONNREFUSED" && code !== "EAGAIN") {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

function brokerCredentials(env: NodeJS.ProcessEnv) {
  const endpoint = env[MCP_SUBPROCESS_BROKER_SOCKET_ENV]?.trim();
  const key = env[MCP_SUBPROCESS_BROKER_KEY_ENV]?.trim();
  return endpoint && key ? { endpoint, key } : null;
}

export function createMcpSubprocessBrokerClient(
  env: NodeJS.ProcessEnv,
): UnifiedMcpClient | null {
  const credentials = brokerCredentials(env);
  if (!credentials) return null;
  const { endpoint, key } = credentials;
  return {
    get: (requestPath) =>
      requestBrokerWithStartupRetry(
        endpoint,
        key,
        {
          method: "GET",
          path: requestPath,
        },
        BROKER_PATH,
      ),
    post: (requestPath, options) =>
      requestBrokerWithStartupRetry(
        endpoint,
        key,
        {
          method: "POST",
          path: requestPath,
          ...(options?.body !== undefined ? { body: options.body } : {}),
        },
        BROKER_PATH,
      ),
  };
}

export function createMcpSubprocessToolCaller(env: NodeJS.ProcessEnv) {
  const credentials = brokerCredentials(env);
  if (!credentials) return null;
  const { endpoint, key } = credentials;
  return (call: BrokerToolCall) =>
    requestBrokerWithStartupRetry(endpoint, key, call, BROKER_CALL_PATH);
}
