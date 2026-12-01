import { randomUUID } from "node:crypto";
import { getConversationId, getCurrentAgentId } from "@/agent/context";
import { getBackend } from "@/backend";
import { getClient } from "@/backend/api/client";
import {
  getCurrentWorkingDirectory,
  getRuntimeContext,
} from "@/runtime-context";
import {
  SCRIPT_EXCLUDED_TOOLS,
  serializeClientTools,
} from "@/tools/client-tool-serialization";
import type {
  WorkflowToolCaller,
  WorkflowToolInfo,
  WorkflowToolResult,
} from "@/tools/workflow/types";

import { debugLog } from "@/utils/debug";

interface ScriptScopeArgs {
  parentScope?: { agentId: string; conversationId: string };
  signal?: AbortSignal;
}

export interface ScriptToolScope {
  callTool: WorkflowToolCaller;
  builtinToolNames: string[];
  listTools(): Promise<WorkflowToolInfo[]>;
  env: Readonly<Record<string, string>>;
  cleanup(): Promise<void>;
}

interface ServerTool extends WorkflowToolInfo {
  requiresApproval: boolean;
}

async function loadServerTools(
  agentId: string | null,
  builtins: ReadonlySet<string>,
): Promise<Map<string, ServerTool>> {
  const tools = new Map<string, ServerTool>();
  if (!agentId || !getBackend().capabilities.serverSideToolManagement) {
    return tools;
  }
  try {
    const agent = await (await getClient()).agents.retrieve(agentId, {
      include: ["agent.tools"],
    });
    const approvalRules = new Set(
      (agent.tool_rules ?? [])
        .filter((rule) => rule.type === "requires_approval")
        .map((rule) => rule.tool_name),
    );
    for (const tool of agent.tools ?? []) {
      const name = tool.name;
      if (!name || tool.tool_type === "external_mcp") continue;
      if (builtins.has(name) || SCRIPT_EXCLUDED_TOOLS.has(name)) continue;
      tools.set(name, {
        name,
        description: tool.description ?? "",
        inputSchema: (tool.json_schema?.parameters ?? {}) as Record<
          string,
          unknown
        >,
        requiresApproval:
          tool.default_requires_approval === true || approvalRules.has(name),
      });
    }
  } catch {}
  return tools;
}

async function callServerTool(
  agentId: string | null,
  tool: ServerTool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<WorkflowToolResult> {
  if (!agentId) throw new Error(`${tool.name} requires an invoking agent.`);
  if (tool.requiresApproval) {
    throw new Error(
      `${tool.name} needs approval, which a script cannot request; call it directly.`,
    );
  }
  const result = await (await getClient()).agents.tools.run(
    tool.name,
    { agent_id: agentId, args },
    signal ? { signal } : {},
  );
  const value =
    result.status === "success"
      ? result.func_return
      : (result.stderr?.join("\n") ?? result.func_return);
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value ?? null),
      },
    ],
    isError: result.status !== "success",
  };
}

function isOwningAgentId(value: string | null | undefined): value is string {
  return (
    value?.startsWith("agent-") === true && !value.startsWith("agent-free:")
  );
}

export async function resolveScriptParentAgentId(
  args: ScriptScopeArgs,
): Promise<string | null> {
  let parentAgentId: string | null | undefined = args.parentScope?.agentId;
  if (!isOwningAgentId(parentAgentId)) {
    parentAgentId = getRuntimeContext()?.agentId;
  }
  const conversationId =
    args.parentScope?.conversationId ?? getConversationId();
  if (!isOwningAgentId(parentAgentId)) {
    if (conversationId && conversationId !== "default") {
      const conversation = (await getBackend().retrieveConversation(
        conversationId,
      )) as unknown as {
        agent_id: string | null;
        parent_agent_id?: string | null;
      };
      parentAgentId =
        conversation.agent_id ?? conversation.parent_agent_id ?? null;
    } else {
      parentAgentId = getCurrentAgentId();
    }
  }
  return isOwningAgentId(parentAgentId) ? parentAgentId : null;
}

export async function createScriptToolScope(
  parentAgentId: string | null,
  signal?: AbortSignal,
  options?: { disableAutoBackground?: boolean },
): Promise<ScriptToolScope> {
  const toolContextId = getRuntimeContext()?.toolContextId ?? null;
  const manager = await import("@/tools/manager");
  const permissionModeState = toolContextId
    ? manager.getExecutionContextPermissionModeState(toolContextId)
    : undefined;
  const permissionCwd = getCurrentWorkingDirectory();
  const context = toolContextId
    ? manager.getExecutionContextById(toolContextId)
    : undefined;
  const builtinSchemas = (
    context
      ? serializeClientTools(
          context.toolRegistry,
          context.externalTools,
          context.modTools,
          manager.getServerToolName,
        )
      : []
  ).filter((schema) => !SCRIPT_EXCLUDED_TOOLS.has(schema.name));
  const builtins = new Set(builtinSchemas.map((schema) => schema.name));
  const serverTools = await loadServerTools(parentAgentId, builtins);
  const builtinToolNames = [...builtins, ...serverTools.keys()];
  let mcpSession:
    | Promise<
        ReturnType<typeof import("@/cli/subcommands/mcp").createAgentMcpSession>
      >
    | undefined;
  const mcp = () => {
    if (!parentAgentId)
      throw new Error("MCP tools require an invoking parent agent.");
    mcpSession ??= import("@/cli/subcommands/mcp").then((module) =>
      module.createAgentMcpSession(parentAgentId),
    );
    return mcpSession;
  };
  const { getShellEnv } = await import("@/tools/impl/shell-env");
  const secrets = await import("@/utils/secrets-store");
  if (parentAgentId)
    await secrets.ensureSecretsLoaded(parentAgentId).catch(() => undefined);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(await getShellEnv(signal))) {
    if (typeof value === "string") env[key] = value;
  }
  if (parentAgentId) Object.assign(env, secrets.loadSecrets(parentAgentId));
  return {
    builtinToolNames,
    env,
    listTools: async () => {
      const mcpTools = parentAgentId
        ? await (await mcp()).listTools().catch(() => [])
        : [];
      return [
        ...builtinSchemas.map((schema) => ({
          name: schema.name,
          description: schema.description,
          inputSchema: schema.parameters as Record<string, unknown>,
        })),
        ...serverTools.values(),
        ...mcpTools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
        })),
      ];
    },
    callTool: async (toolName, toolArgs) => {
      signal?.throwIfAborted();
      const serverTool = serverTools.get(toolName);
      if (serverTool) {
        return callServerTool(parentAgentId, serverTool, toolArgs, signal);
      }
      const toolCallId = `script-${randomUUID()}`;
      const { decision, settingsError } = await manager.checkToolPermission(
        toolName,
        toolArgs,
        permissionCwd,
        permissionModeState && { ...permissionModeState },
        parentAgentId ?? undefined,
        toolContextId,
        toolCallId,
      );
      if (settingsError) throw new Error(settingsError);
      if (decision !== "allow") {
        throw new Error(
          decision === "deny"
            ? `${toolName} is denied by permission rules.`
            : `${toolName} needs approval, which a script cannot request; call it directly or add an allow rule.`,
        );
      }
      if (builtins.has(toolName)) {
        debugLog("script-tools", "Calling %s", toolName);
        const result = await manager.executeTool(toolName, toolArgs, {
          toolCallId,
          disableAutoBackground: options?.disableAutoBackground,
          ...(toolContextId ? { toolContextId } : {}),
          ...(signal ? { signal } : {}),
        });
        const { toolReturn } = result;
        let text = toolReturn;
        if (Array.isArray(toolReturn)) {
          const textParts = toolReturn.flatMap((part) =>
            part.type === "text" &&
            "text" in part &&
            typeof part.text === "string"
              ? [part.text]
              : [],
          );
          text =
            textParts.length === toolReturn.length
              ? textParts.join("\n")
              : JSON.stringify(toolReturn);
        }
        return {
          content: [{ type: "text", text }],
          isError: result.status === "error",
        };
      }
      return (await mcp()).callTool(
        toolName,
        toolArgs,
        signal ? { signal } : {},
      );
    },
    cleanup: async () => {
      await mcpSession
        ?.then((session) => session.close())
        .catch(() => undefined);
    },
  };
}
