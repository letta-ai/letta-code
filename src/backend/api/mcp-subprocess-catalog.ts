import { isRecord } from "@/utils/type-guards";
import type { BrokerToolCall } from "./mcp-subprocess-client";
import { assignMcpServerAliases, nameServerMcpTools } from "./mcp-tool-names";
import {
  listUnifiedMcpServers,
  listUnifiedMcpTools,
  runUnifiedMcpTool,
  type UnifiedMcpClient,
  type UnifiedMcpServer,
  type UnifiedMcpTool,
} from "./unified-mcp";

const CATALOG_TTL_MS = 5 * 60_000;
const MAX_CATALOGS = 64;

interface Catalog {
  expiresAt: number;
  servers: Promise<UnifiedMcpServer[]>;
  tools: Map<string, Promise<UnifiedMcpTool[]>>;
}

export type McpSubprocessCatalogs = Map<string, Catalog>;

async function findTool(
  catalog: Catalog,
  client: UnifiedMcpClient,
  call: BrokerToolCall,
) {
  const servers = await catalog.servers;
  const aliases = assignMcpServerAliases(
    servers.map((server) => ({
      key: `server:${server.id}`,
      name: server.serverName,
      kind: "server",
    })),
  );
  const toolLists = await Promise.all(
    servers.flatMap((server) => {
      const alias = aliases.get(`server:${server.id}`);
      if (
        !alias ||
        !call.toolName.startsWith(`mcp__${alias}__`) ||
        (call.hosted && server.serverType === "stdio")
      ) {
        return [];
      }
      let tools = catalog.tools.get(server.id);
      if (!tools) {
        tools = listUnifiedMcpTools(client, call.agentId, server.id).catch(
          (error: unknown) => {
            catalog.tools.delete(server.id);
            throw error;
          },
        );
        catalog.tools.set(server.id, tools);
      }
      return [tools.then((tools) => ({ server, alias, tools }))];
    }),
  );
  const usedNames = new Set<string>();
  for (const { server, alias, tools } of toolLists) {
    const match = nameServerMcpTools(server, alias, tools, usedNames).find(
      ({ name }) => name === call.toolName,
    );
    if (match) return { mcpServerId: server.id, toolId: match.tool.id };
  }
  return null;
}

function isToolNotFound(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.status === 404 ||
      error.code === "tool_not_found" ||
      (isRecord(error.error) && error.error.code === "tool_not_found"))
  );
}

export async function callMcpSubprocessTool({
  catalogs,
  call,
  originatorToken,
  conversationId,
  client,
}: {
  catalogs: McpSubprocessCatalogs;
  call: BrokerToolCall;
  originatorToken?: string;
  conversationId?: string;
  client: UnifiedMcpClient;
}) {
  const key = JSON.stringify([call.agentId, originatorToken]);
  const now = Date.now();
  for (const [key, catalog] of catalogs) {
    if (catalog.expiresAt <= now) catalogs.delete(key);
  }
  const load = (stale?: Catalog) => {
    const current = catalogs.get(key);
    const catalog: Catalog =
      current && current !== stale
        ? current
        : {
            expiresAt: Date.now() + CATALOG_TTL_MS,
            servers: listUnifiedMcpServers(client, call.agentId).catch(
              (error: unknown) => {
                if (catalogs.get(key) === catalog) catalogs.delete(key);
                throw error;
              },
            ),
            tools: new Map(),
          };
    catalogs.delete(key);
    catalogs.set(key, catalog);
    while (catalogs.size > MAX_CATALOGS) {
      const oldest = catalogs.keys().next().value;
      if (oldest === undefined) break;
      catalogs.delete(oldest);
    }
    return catalog;
  };
  const cached = catalogs.get(key);
  let catalog = load();
  let notFound: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      const target = await findTool(catalog, client, call);
      if (target) {
        return await runUnifiedMcpTool({
          client,
          agentId: call.agentId,
          args: call.args,
          conversationId,
          ...target,
        });
      }
    } catch (error) {
      if (!isToolNotFound(error)) throw error;
      notFound = error;
    }
    if (attempt > 0 || (!cached && notFound === undefined)) break;
    catalog = load(catalog);
  }
  if (notFound !== undefined) {
    if (catalogs.get(key) === catalog) catalogs.delete(key);
    throw notFound;
  }
  return null;
}
