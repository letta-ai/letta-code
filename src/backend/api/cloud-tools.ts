import { APIError } from "@letta-ai/letta-client";
import {
  CallToolResultSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getRuntimeContext } from "@/runtime-context";
import { debugLog } from "@/utils/debug";
import { getClient } from "./client";
import {
  CLOUD_TOOL_LIST_OPTIONS,
  CLOUD_TOOL_LIST_PATH,
  type CloudToolCatalogs,
  getCloudToolCatalog,
} from "./cloud-tool-catalog-cache";
import {
  getMcpOriginatorRunId,
  resolveMcpOriginatorToken,
} from "./mcp-originator-resolver";
import { createMcpSubprocessBrokerClient } from "./mcp-subprocess-client";
import { type UnifiedMcpClient, withMcpTimeout } from "./unified-mcp";

export const cloudToolServerNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/);

const catalogSchema = z.object({
  serverName: cloudToolServerNameSchema,
  instructions: z.string(),
  tools: z.unknown(),
});
export type CloudToolCatalog = Omit<z.infer<typeof catalogSchema>, "tools"> & {
  tools: ReturnType<typeof ListToolsResultSchema.parse>["tools"];
};

const directCatalogs: CloudToolCatalogs = new Map();

export async function getCloudToolsClient(
  env: NodeJS.ProcessEnv = process.env,
): Promise<UnifiedMcpClient> {
  if (resolveBackendMode() !== "api") {
    throw new Error("Caller-scoped API tools require the API backend");
  }
  const { getBackend } = await import("@/backend");
  if (!getBackend().capabilities.serverSideToolManagement) {
    throw new Error("Active backend does not support API tools");
  }
  const client = createMcpSubprocessBrokerClient(env) ?? (await getClient());
  return {
    get: (path) => client.get(path),
    post: async (path, options) => {
      const context = getRuntimeContext();
      const currentRunId = () => getMcpOriginatorRunId(context);
      const runId = currentRunId();
      const token = await resolveMcpOriginatorToken(runId);
      const originatorToken =
        token && currentRunId() === runId ? token : undefined;
      const requestOptions = {
        ...options,
        ...(originatorToken
          ? {
              headers: {
                "x-letta-mcp-originator-token": originatorToken,
                "x-letta-mcp-originator-isolation": "1",
              },
            }
          : {}),
      };
      if (
        path !== CLOUD_TOOL_LIST_PATH ||
        options?.headers ||
        !("apiKey" in client)
      ) {
        return client.post(path, requestOptions);
      }

      const apiKey = client.apiKey;
      const result = await getCloudToolCatalog(
        directCatalogs,
        [client.baseURL, apiKey ?? ""],
        originatorToken,
        () => client.withOptions({ apiKey }).post(path, requestOptions),
      );
      if (result.status === 403) {
        throw new APIError(403, undefined, "Forbidden", undefined);
      }
      return result.value;
    },
  };
}

export async function listCloudTools(
  client: UnifiedMcpClient,
): Promise<CloudToolCatalog> {
  const { serverName, instructions, tools } = catalogSchema.parse(
    await client.post(CLOUD_TOOL_LIST_PATH, {
      ...CLOUD_TOOL_LIST_OPTIONS,
      body: {},
    }),
  );
  return {
    serverName,
    instructions,
    tools: ListToolsResultSchema.parse({ tools }).tools,
  };
}

export async function discoverCloudTools(
  env: NodeJS.ProcessEnv = process.env,
  client?: UnifiedMcpClient,
): Promise<CloudToolCatalog | null> {
  try {
    return await withMcpTimeout(
      client
        ? listCloudTools(client)
        : getCloudToolsClient(env).then(listCloudTools),
      CLOUD_TOOL_LIST_OPTIONS.timeout,
      "Cloud tool discovery",
    );
  } catch {
    debugLog("mcp", "Cloud tool discovery unavailable");
    return null;
  }
}

export async function callCloudTool(
  client: UnifiedMcpClient,
  name: string,
  args: Record<string, unknown>,
) {
  return CallToolResultSchema.parse(
    await client.post("/v1/subagent-tools/call", {
      body: { name, arguments: args },
    }),
  );
}
