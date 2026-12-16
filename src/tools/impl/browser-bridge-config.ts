import { resolve } from "node:path";
import type { StdioMcpServerConfig } from "@/mcp-client";
import {
  electronRunAsNodeEnv,
  resolveLettaInvocation,
} from "@/utils/letta-cli-launcher";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { openBrowserBridge } from "./browser-bridge";

export const BROWSER_BRIDGE = "browser-bridge";

export async function discoverBrowserBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<StdioMcpServerConfig | null> {
  try {
    using bridge = await openBrowserBridge(env);
    const status = await bridge.request<{ connectedBrowsers: unknown[] }>(
      "bridge.status",
      {},
      undefined,
      150,
    );
    if (
      !Array.isArray(status.connectedBrowsers) ||
      !status.connectedBrowsers.length
    )
      return null;
    const invocation = resolveLettaInvocation(env) ?? {
      command: "letta",
      args: [],
    };
    return {
      name: BROWSER_BRIDGE,
      transport: "stdio",
      command: invocation.command,
      args: [...invocation.args, "mcp", "serve-browser"],
      env: {
        ...electronRunAsNodeEnv(invocation.command),
        LETTA_CONFIG_DIR: resolveGlobalConfigDir(env),
        ...(env.LETTA_BROWSER_BRIDGE_CONFIG && {
          LETTA_BROWSER_BRIDGE_CONFIG: resolve(env.LETTA_BROWSER_BRIDGE_CONFIG),
        }),
      },
    };
  } catch {
    return null;
  }
}
