import type { McpServerConfig } from "@/mcp-client";
import { settingsManager } from "@/settings-manager";
import { discoverMcpServers } from "@/tools/impl/cloud-tools-config";

export async function getLocalServers(
  deps: {
    getLocalServers?: (id: string) => McpServerConfig[];
    env?: NodeJS.ProcessEnv;
  },
  agentId: string,
): Promise<McpServerConfig[]> {
  if (deps.getLocalServers) return deps.getLocalServers(agentId);
  const servers = settingsManager.getMcpServers(agentId);
  const { cloud, browser } = await discoverMcpServers(deps.env ?? process.env);
  const local = cloud
    ? [...servers.filter((s) => s.name !== cloud.name), cloud]
    : servers;
  return browser && !local.some((s) => s.name === browser.name)
    ? [...local, browser]
    : local;
}
