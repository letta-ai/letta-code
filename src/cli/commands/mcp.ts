import type { Buffers, Line } from "@/cli/helpers/accumulator";
import { formatErrorDetails } from "@/cli/helpers/error-formatter";
import type { McpServerConfig } from "@/mcp-client";
import { replaceClientMcpServers } from "@/mcp-runtime";
import { settingsManager } from "@/settings-manager";

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type CommandLine = Extract<Line, { kind: "command" }>;

let activeCommandId: string | null = null;

export function setActiveCommandId(id: string | null): void {
  activeCommandId = id;
}

export interface McpCommandContext {
  agentId: string;
  buffersRef: { current: Buffers };
  refreshDerived: () => void;
  setCommandRunning: (running: boolean) => void;
}

export function addCommandResult(
  buffersRef: { current: Buffers },
  refreshDerived: () => void,
  input: string,
  output: string,
  success: boolean,
  phase: "running" | "finished" = "finished",
): string {
  const cmdId = activeCommandId ?? uid("cmd");
  const existing = buffersRef.current.byId.get(cmdId);
  const nextInput =
    existing && existing.kind === "command" ? existing.input : input;
  const line: CommandLine = {
    kind: "command",
    id: cmdId,
    input: nextInput,
    output,
    phase,
    ...(phase === "finished" && { success }),
  };
  buffersRef.current.byId.set(cmdId, line);
  if (!buffersRef.current.order.includes(cmdId)) {
    buffersRef.current.order.push(cmdId);
  }
  refreshDerived();
  return cmdId;
}

export function updateCommandResult(
  buffersRef: { current: Buffers },
  refreshDerived: () => void,
  cmdId: string,
  input: string,
  output: string,
  success: boolean,
  phase: "running" | "finished" = "finished",
): void {
  const existing = buffersRef.current.byId.get(cmdId);
  const nextInput =
    existing && existing.kind === "command" ? existing.input : input;
  const line: CommandLine = {
    kind: "command",
    id: cmdId,
    input: nextInput,
    output,
    phase,
    ...(phase === "finished" && { success }),
  };
  buffersRef.current.byId.set(cmdId, line);
  refreshDerived();
}

function parseCommandArgs(commandStr: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";

  for (let i = 0; i < commandStr.length; i++) {
    const char = commandStr[i];
    if (!char) continue;

    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = "";
    } else if (/\s/.test(char) && !inQuotes) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }

  if (current) {
    args.push(current);
  }

  return args;
}

interface McpAddArgs {
  transport: "http" | "sse" | "stdio";
  name: string;
  url: string | null;
  command: string | null;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
  headers: Record<string, string>;
  authTokenEnv: string | null;
}

export type McpAddParseResult =
  | { ok: true; args: McpAddArgs }
  | { ok: false; error: string };

const MCP_ADD_VALUE_FLAGS = new Map<string, string>([
  ["--transport", "--transport"],
  ["-t", "--transport"],
  ["--cwd", "--cwd"],
  ["--env", "--env"],
  ["-e", "--env"],
  ["--header", "--header"],
  ["-h", "--header"],
  ["--auth-env", "--auth-env"],
]);

function parseHeader(value: string): [string, string] | null {
  const colon = value.indexOf(":");
  const equals = value.indexOf("=");
  const separator =
    colon > 0 && (equals < 0 || colon < equals) ? colon : equals;
  if (separator <= 0) return null;
  const name = value.slice(0, separator).trim();
  const headerValue = value.slice(separator + 1).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !headerValue) {
    return null;
  }
  return [name, headerValue];
}

export function parseMcpAddArgs(parts: string[]): McpAddParseResult {
  let transport: "http" | "sse" | "stdio" | null = null;
  let name: string | null = null;
  let url: string | null = null;
  let command: string | null = null;
  const args: string[] = [];
  let cwd: string | null = null;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let authTokenEnv: string | null = null;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const inStdioArgs = transport === "stdio" && command !== null;
    const equalsIndex = part.startsWith("--") ? part.indexOf("=") : -1;
    const rawFlag = equalsIndex > 0 ? part.slice(0, equalsIndex) : part;
    const flag = MCP_ADD_VALUE_FLAGS.get(rawFlag);

    if (flag && !(inStdioArgs && flag !== "--env" && flag !== "--cwd")) {
      let value: string | undefined;
      if (equalsIndex > 0) {
        value = part.slice(equalsIndex + 1);
      } else {
        i++;
        value = parts[i];
      }
      if (value === undefined || value === "") {
        return { ok: false, error: `Missing value for ${flag}` };
      }

      if (flag === "--transport") {
        const normalized = value.toLowerCase();
        if (normalized === "http" || normalized === "streamable_http") {
          transport = "http";
        } else if (normalized === "sse" || normalized === "stdio") {
          transport = normalized;
        } else {
          return {
            ok: false,
            error: `Invalid --transport "${value}" (expected http, sse, or stdio)`,
          };
        }
      } else if (flag === "--cwd") {
        cwd = value;
      } else if (flag === "--env") {
        const separator = value.indexOf("=");
        if (separator <= 0) {
          return {
            ok: false,
            error: `Invalid --env "${value}" (expected KEY=VALUE)`,
          };
        }
        env[value.slice(0, separator)] = value.slice(separator + 1);
      } else if (flag === "--header") {
        const header = parseHeader(value);
        if (!header) {
          return {
            ok: false,
            error: `Invalid --header "${value}" (expected "Name: value")`,
          };
        }
        headers[header[0]] = header[1];
      } else {
        authTokenEnv = value;
      }
      continue;
    }

    if (inStdioArgs) {
      args.push(part);
      continue;
    }

    if (part.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${rawFlag}` };
    }

    if (!name) {
      name = part;
    } else if (transport === "stdio") {
      command = part;
    } else if (!url) {
      url = part;
    } else {
      return { ok: false, error: `Unexpected argument: ${part}` };
    }
  }

  if (!transport) {
    return { ok: false, error: "Missing --transport <http|sse|stdio>" };
  }
  if (!name) {
    return { ok: false, error: "Missing server name" };
  }
  if (transport !== "stdio" && !url) {
    return { ok: false, error: "Missing server URL" };
  }
  if (transport === "stdio" && !command) {
    return { ok: false, error: "Missing stdio command" };
  }
  if (transport === "stdio" && Object.keys(headers).length > 0) {
    return { ok: false, error: "--header is only supported for http and sse" };
  }
  if (transport !== "stdio" && (cwd || Object.keys(env).length > 0)) {
    return { ok: false, error: "--cwd and --env are only supported for stdio" };
  }

  return {
    ok: true,
    args: {
      transport,
      name,
      url,
      command,
      args,
      cwd,
      env,
      headers,
      authTokenEnv,
    },
  };
}

export async function handleMcpAdd(
  ctx: McpCommandContext,
  msg: string,
  commandStr: string,
): Promise<void> {
  const parts = parseCommandArgs(commandStr);
  const parsed = parseMcpAddArgs(parts);

  if (!parsed.ok) {
    addCommandResult(
      ctx.buffersRef,
      ctx.refreshDerived,
      msg,
      `${parsed.error}\n\n` +
        'Usage: /mcp add --transport <http|sse|stdio> <name> <url|command> [--header "key: value"] [--auth-env TOKEN_ENV_VAR]\n\nExamples:\n  /mcp add --transport http notion https://mcp.notion.com/mcp\n  /mcp add --transport http secure-api https://api.example.com/mcp --auth-env MCP_API_TOKEN',
      false,
    );
    return;
  }
  const args = parsed.args;

  const cmdId = addCommandResult(
    ctx.buffersRef,
    ctx.refreshDerived,
    msg,
    `Creating MCP server "${args.name}"...`,
    false,
    "running",
  );

  ctx.setCommandRunning(true);
  let existing: McpServerConfig[] = [];
  let runtimeReplaced = false;

  try {
    existing = settingsManager.getMcpServers(ctx.agentId);
    if (existing.some((server) => server.name === args.name)) {
      throw new Error(`MCP server "${args.name}" already exists`);
    }

    if (args.authTokenEnv && !/^[A-Z_][A-Z0-9_]*$/.test(args.authTokenEnv)) {
      throw new Error(
        `Invalid token environment variable name: ${args.authTokenEnv}`,
      );
    }
    const headers = {
      ...args.headers,
      ...(args.authTokenEnv
        ? { Authorization: `Bearer \${${args.authTokenEnv}}` }
        : {}),
    };
    let config: McpServerConfig;
    if (args.transport === "stdio") {
      if (!args.command) throw new Error("Command is required for stdio");
      config = {
        name: args.name,
        transport: "stdio",
        command: args.command,
        args: args.args,
        cwd: args.cwd ?? process.cwd(),
        ...(Object.keys(args.env).length > 0 ? { env: args.env } : {}),
      };
    } else {
      if (!args.url) throw new Error("URL is required for HTTP/SSE");
      config = {
        name: args.name,
        transport: args.transport,
        url: args.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }

    const configs = [...existing, config];
    runtimeReplaced = true;
    const states = await replaceClientMcpServers(ctx.agentId, configs, {
      interactiveOAuth: true,
      onStatus: (status) =>
        updateCommandResult(
          ctx.buffersRef,
          ctx.refreshDerived,
          cmdId,
          msg,
          status,
          false,
          "running",
        ),
    });
    const state = states.find(
      (candidate) => candidate.config.name === args.name,
    );
    if (!state || state.status === "failed") {
      throw new Error(state?.error ?? "MCP server failed to connect");
    }
    settingsManager.setMcpServers(ctx.agentId, configs);
    await settingsManager.flush();

    updateCommandResult(
      ctx.buffersRef,
      ctx.refreshDerived,
      cmdId,
      msg,
      `Added MCP server "${args.name}" to this agent (${args.transport})\nLoaded ${state.tools.length} tool${state.tools.length === 1 ? "" : "s"}`,
      true,
    );
  } catch (error) {
    if (runtimeReplaced) {
      await replaceClientMcpServers(ctx.agentId, existing).catch(() => {});
    }
    const errorDetails = formatErrorDetails(error, "");
    updateCommandResult(
      ctx.buffersRef,
      ctx.refreshDerived,
      cmdId,
      msg,
      `Failed: ${errorDetails}`,
      false,
    );
  } finally {
    ctx.setCommandRunning(false);
  }
}

export function mcpHelpText(): string {
  return [
    "/mcp help",
    "",
    "Manage MCP servers for the current agent. OAuth-protected remote servers open a browser automatically.",
    "",
    "The /mcp manager lists both client-local servers (run on this machine) and server-side servers registered on the Letta server. Server-side servers are configured via the ADE or API; use /mcp to enable or disable their tools for this agent — enabled tools execute on the Letta server.",
    "",
    "USAGE",
    "  /mcp              — open the MCP manager (local + server-side)",
    "  /mcp add ...      — add a client-local server",
    "  /mcp help         — show this help",
    "",
    "OPTIONS FOR /mcp add",
    "  --transport <stdio|http|sse>",
    '  --header "Name: value"       repeatable HTTP/SSE header',
    "  --auth-env TOKEN_ENV_VAR     bearer token from the environment",
    "  --cwd PATH                   stdio working directory",
    "  --env KEY=VALUE              repeatable stdio environment variable",
    "",
    "EXAMPLES",
    "  /mcp add --transport stdio filesystem npx -y @modelcontextprotocol/server-filesystem .",
    "  /mcp add --transport http notion https://mcp.notion.com/mcp",
    "  /mcp add --transport http private https://mcp.example.com/mcp --auth-env MCP_API_TOKEN",
  ].join("\n");
}

export function handleMcpUsage(ctx: McpCommandContext, msg: string): void {
  addCommandResult(
    ctx.buffersRef,
    ctx.refreshDerived,
    msg,
    mcpHelpText(),
    false,
  );
}
