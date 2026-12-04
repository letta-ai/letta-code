import {
  CallToolResultSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getRuntimeContext } from "@/runtime-context";
import {
  getMcpOriginatorRunId,
  resolveMcpOriginatorToken,
} from "./mcp-originator-resolver";
import { getMcpSubprocessBrokerClientOrDefault } from "./mcp-subprocess-broker";
import type { UnifiedMcpClient } from "./unified-mcp";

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
  const client = await getMcpSubprocessBrokerClientOrDefault(env);
  return {
    get: (path) => client.get(path),
    post: async (path, options) => {
      const context = getRuntimeContext();
      const currentRunId = () => getMcpOriginatorRunId(context);
      const runId = currentRunId();
      const token = await resolveMcpOriginatorToken(runId);
      return client.post(path, {
        ...options,
        ...(token && currentRunId() === runId
          ? {
              headers: {
                "x-letta-mcp-originator-token": token,
                "x-letta-mcp-originator-isolation": "1",
              },
            }
          : {}),
      });
    },
  };
}

export async function listCloudTools(
  client: UnifiedMcpClient,
): Promise<CloudToolCatalog> {
  const { serverName, instructions, tools } = catalogSchema.parse(
    await client.post("/v1/subagent-tools/list", { body: {} }),
  );
  return {
    serverName,
    instructions,
    tools: ListToolsResultSchema.parse({ tools }).tools,
  };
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
