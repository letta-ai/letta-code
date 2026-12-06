import { readFile } from "node:fs/promises";
import { LETTA_CLOUD_API_URL } from "@/backend/api/cloud-url";
import { createMcpSubprocessToolCaller } from "@/backend/api/mcp-subprocess-client";
import {
  isLocalBackendEnvEnabled,
  LOCAL_BACKEND_EXPERIMENTAL_ENV,
} from "@/backend/local/paths";
import { resolveGlobalSettingsPath } from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";
import {
  loadMcpCall,
  mcpAgentIdRequired,
  mcpToolResultFromServer,
  parseMcpCommandLine,
  printMcpCallResult,
  printMcpError,
  printMcpUsage,
  resolveMcpAgentId,
  stringValue,
  writeMcpStderr,
  writeMcpStdout,
} from "./mcp-io";

const CALL_OPTIONS = new Set([
  "help",
  "agent",
  "agent-id",
  "args",
  "args-file",
]);

async function readSettings(env: NodeJS.ProcessEnv): Promise<unknown> {
  const path = resolveGlobalSettingsPath(env);
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

export async function tryRunBrokeredMcpCall(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number } | { argv: string[] } | null> {
  if (
    argv[0] !== "mcp" ||
    argv[1] !== "call" ||
    argv.some((arg) => arg === "--backend" || arg.startsWith("--backend=")) ||
    env.LETTA_DESKTOP_CREDENTIALS_IPC === "1" ||
    env.LETTA_STARTUP_LOG_MARKER !== undefined ||
    env.LETTA_STARTUP_LOG_OWNER_PID !== undefined ||
    isLocalBackendEnvEnabled(env)
  ) {
    return null;
  }
  const callTool = createMcpSubprocessToolCaller(env);
  if (!callTool) return null;
  let parsed: ReturnType<typeof parseMcpCommandLine>;
  try {
    parsed = parseMcpCommandLine(argv.slice(1));
  } catch {
    return null;
  }
  if (Object.keys(parsed.values).some((flag) => !CALL_OPTIONS.has(flag))) {
    return null;
  }
  if (parsed.values.help) {
    await printMcpUsage(writeMcpStdout);
    return { exitCode: 0 };
  }
  const agent = stringValue(parsed.values.agent);
  const agentIdFlag = stringValue(parsed.values["agent-id"]);
  const inherit =
    !agent &&
    !agentIdFlag &&
    env.LETTA_CODE_AGENT_ROLE === "subagent" &&
    Boolean(env.LETTA_PARENT_AGENT_ID);
  let settings: unknown;
  try {
    settings = await readSettings(env);
  } catch {
    return null;
  }
  const settingsEnv =
    isRecord(settings) && isRecord(settings.env) ? settings.env : {};
  const baseUrl =
    env.LETTA_BASE_URL ||
    stringValue(settingsEnv.LETTA_BASE_URL) ||
    LETTA_CLOUD_API_URL;
  const hosted = baseUrl === LETTA_CLOUD_API_URL;
  if (
    hosted &&
    env[LOCAL_BACKEND_EXPERIMENTAL_ENV] === undefined &&
    isRecord(settings) &&
    settings.preferredBackendMode === "local"
  ) {
    return null;
  }

  try {
    const agentId = resolveMcpAgentId(agent, agentIdFlag, env);
    if (!agentId) throw mcpAgentIdRequired();
    const { toolName, args } = await loadMcpCall(parsed, {});
    const result = await callTool({ agentId, toolName, args, hosted, inherit });
    if (result !== null) {
      return {
        exitCode: await printMcpCallResult(
          writeMcpStdout,
          mcpToolResultFromServer(result),
        ),
      };
    }
    if (parsed.values["args-file"] !== "-") return null;
    return {
      argv: [
        "mcp",
        "call",
        ...(agent ? [`--agent=${agent}`] : []),
        ...(agentIdFlag ? [`--agent-id=${agentIdFlag}`] : []),
        `--args=${JSON.stringify(args)}`,
        "--",
        toolName,
      ],
    };
  } catch (error) {
    await printMcpError(writeMcpStderr, error);
    return { exitCode: 1 };
  }
}
