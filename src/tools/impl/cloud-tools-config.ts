import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  cloudToolServerNameSchema,
  discoverCloudTools,
} from "@/backend/api/cloud-tools";
import {
  type UnifiedMcpClient,
  withMcpTimeout,
} from "@/backend/api/unified-mcp";
import type { StdioMcpServerConfig } from "@/mcp-client";
import { debugLog } from "@/utils/debug";
import {
  electronRunAsNodeEnv,
  resolveLettaInvocation,
} from "@/utils/letta-cli-launcher";
import { getMcpRelayEnv, MCP_RELAY_ENV_NAMES } from "@/utils/mcp-relay-env";
import { discoverBrowserBridgeConfig } from "./browser-bridge-config";

export async function discoverCloudToolsConfig(
  env: NodeJS.ProcessEnv = process.env,
  client?: UnifiedMcpClient,
): Promise<StdioMcpServerConfig | null> {
  const catalog = await discoverCloudTools(env, client);
  if (!catalog?.tools.length) return null;
  const invocation = resolveLettaInvocation(env) ?? {
    command: "letta",
    args: [],
  };
  return {
    name: catalog.serverName,
    transport: "stdio",
    command: invocation.command,
    args: [...invocation.args, "mcp", "serve"],
    env: getMcpRelayEnv(env, electronRunAsNodeEnv(invocation.command)),
  };
}

export async function discoverMcpServers(env: NodeJS.ProcessEnv) {
  const [cloud, browser] = await Promise.all([
    discoverCloudToolsConfig(env),
    discoverBrowserBridgeConfig(env),
  ]);
  return { cloud, browser };
}

type Servers = Awaited<ReturnType<typeof discoverMcpServers>>;

export function nativeMcpServers(
  { cloud, browser }: Servers,
  harness: "claude-code" | "cursor",
) {
  return {
    ...(cloud && {
      [cloud.name]: {
        command: cloud.command,
        args: cloud.args,
        env: {
          ...(harness === "claude-code" &&
            Object.fromEntries(
              MCP_RELAY_ENV_NAMES.map((name) => [name, `${"${"}${name}:-}`]),
            )),
          ...electronRunAsNodeEnv(cloud.command),
        },
      },
    }),
    ...(browser && {
      [browser.name]: {
        command: browser.command,
        args: browser.args,
        env: browser.env,
      },
    }),
  };
}

const tomlKey = /[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*'/g;
const tomlKeyPath = `(?:${tomlKey.source})(?:[ \t]*\\.[ \t]*(?:${tomlKey.source}))*`;
const tomlTable = new RegExp(
  `^\\[(\\[?)[ \t]*(${tomlKeyPath})[ \t]*\\](\\]?)$`,
);
const tomlAssignment = new RegExp(`^(${tomlKeyPath})[ \t]*=`);

function decodeTomlKey(key: string): string {
  if (key.startsWith("'")) return key.slice(1, -1);
  if (!key.startsWith('"')) return key;
  return JSON.parse(
    key.replace(
      /\\(?:U([\da-fA-F]{8})|.)/g,
      (sequence: string, codePoint?: string) =>
        codePoint
          ? JSON.stringify(
              String.fromCodePoint(Number.parseInt(codePoint, 16)),
            ).slice(1, -1)
          : sequence,
    ),
  );
}

async function readCodexMcpServerNames(path: string): Promise<Set<string>> {
  try {
    const config = (await readFile(path, "utf8")).replace(
      /"{3}(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'{3}(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
      (token) => {
        if (token.startsWith("#")) return "";
        return token.includes("\n") ? '""' : token;
      },
    );
    const names = new Set<string>();
    let table: string[] = [];
    for (const line of config.split(/\r?\n/)) {
      const statement = line.trim();
      const header = tomlTable.exec(statement);
      if (header && header[1]?.length !== header[3]?.length) return new Set();
      const keyPath = header?.[2] ?? tomlAssignment.exec(statement)?.[1];
      if (keyPath === undefined) continue;
      const keys = Array.from(keyPath.matchAll(tomlKey), ([key]) =>
        decodeTomlKey(key),
      );
      if (header) table = keys;
      const [section, name] = header ? keys : [...table, ...keys];
      if (section === "mcp_servers" && name !== undefined) names.add(name);
    }
    return names;
  } catch {
    return new Set();
  }
}

export async function codexMcpConfigArgs(
  { cloud, browser }: Servers,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string[]> {
  if (!cloud && !browser) return [];
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
  const existingNames = await readCodexMcpServerNames(
    resolve(cwd, codexHome, "config.toml"),
  );
  return [browser, cloud].flatMap((config) => {
    if (!config || !cloudToolServerNameSchema.safeParse(config.name).success)
      return [];
    const base = config === browser ? "browser_bridge" : config.name;
    let name = base;
    for (let attempt = 1; existingNames.has(name); attempt++) {
      const suffix = attempt === 1 ? "-subagent" : `-subagent-${attempt}`;
      name = base.slice(0, 64 - suffix.length) + suffix;
    }
    existingNames.add(name);
    const prefix = `mcp_servers.${name}`;
    const envNames =
      config === browser
        ? Object.keys(config.env ?? {}).filter(
            (name) => name !== "ELECTRON_RUN_AS_NODE",
          )
        : MCP_RELAY_ENV_NAMES;
    return [
      "-c",
      `${prefix}.command=${JSON.stringify(config.command)}`,
      "-c",
      `${prefix}.args=${JSON.stringify(config.args ?? [])}`,
      "-c",
      `${prefix}.env_vars=${JSON.stringify(envNames)}`,
      ...(config.env?.ELECTRON_RUN_AS_NODE
        ? ["-c", `${prefix}.env.ELECTRON_RUN_AS_NODE="1"`]
        : []),
    ];
  });
}

export async function discoverCodexMcpConfig(
  env: NodeJS.ProcessEnv,
  cwd: string,
  discover = discoverMcpServers,
) {
  const load = async () => {
    const servers = await discover(env);
    const { ELECTRON_RUN_AS_NODE: _, ...browserEnv } =
      servers.browser?.env ?? {};
    return {
      browserEnv,
      browserConfig: JSON.stringify(servers.browser),
      args: await codexMcpConfigArgs(servers, env, cwd),
    };
  };
  try {
    return await withMcpTimeout(load(), 5_000, "Worker MCP configuration");
  } catch {
    debugLog("mcp", "Worker MCP configuration unavailable");
    return undefined;
  }
}
