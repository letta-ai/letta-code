import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  cloudToolServerNameSchema,
  getCloudToolsClient,
  listCloudTools,
} from "@/backend/api/cloud-tools";
import type { UnifiedMcpClient } from "@/backend/api/unified-mcp";
import type { StdioMcpServerConfig } from "@/mcp-client";
import { debugLog } from "@/utils/debug";
import { resolveLettaInvocation } from "@/utils/letta-cli-launcher";
import { getMcpRelayEnv, MCP_RELAY_ENV_NAMES } from "@/utils/mcp-relay-env";

/** Ephemeral configuration; credentials are inherited, never written to settings. */
export async function discoverCloudToolsConfig(
  env: NodeJS.ProcessEnv = process.env,
  client?: UnifiedMcpClient,
): Promise<StdioMcpServerConfig | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const catalog = await Promise.race([
      (async () =>
        listCloudTools(client ?? (await getCloudToolsClient(env))))(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          debugLog("mcp", "Cloud tool discovery timed out after 3 seconds");
          resolve(null);
        }, 3_000);
      }),
    ]);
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
      env: getMcpRelayEnv(env),
    };
  } catch {
    debugLog("mcp", "Cloud tool discovery unavailable");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function nativeCloudToolsConfig(config: StdioMcpServerConfig | null) {
  return config
    ? {
        [config.name]: {
          command: config.command,
          args: config.args,
          env: Object.fromEntries(
            MCP_RELAY_ENV_NAMES.map((name) => [name, `${"${"}${name}:-}`]),
          ),
        },
      }
    : {};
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

export async function cloudToolsConfigArgs(
  config: StdioMcpServerConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<string[]> {
  if (!config || !cloudToolServerNameSchema.safeParse(config.name).success)
    return [];
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
  const existingNames = await readCodexMcpServerNames(
    resolve(cwd, codexHome, "config.toml"),
  );
  let name = config.name;
  for (let attempt = 1; existingNames.has(name); attempt++) {
    const suffix = attempt === 1 ? "-subagent" : `-subagent-${attempt}`;
    name = config.name.slice(0, 64 - suffix.length) + suffix;
  }
  const prefix = `mcp_servers.${name}`;
  return [
    "-c",
    `${prefix}.command=${JSON.stringify(config.command)}`,
    "-c",
    `${prefix}.args=${JSON.stringify(config.args ?? [])}`,
    "-c",
    `${prefix}.env_vars=${JSON.stringify(MCP_RELAY_ENV_NAMES)}`,
  ];
}
