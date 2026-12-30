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
import { excludedClientTools } from "./filter";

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
    const excluded = excludedClientTools();
    for (const tool of agent.tools ?? []) {
      const name = tool.name;
      if (!name || tool.tool_type === "external_mcp") continue;
      if (
        excluded.has(name) ||
        builtins.has(name) ||
        SCRIPT_EXCLUDED_TOOLS.has(name)
      )
        continue;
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
  options?: {
    parentScope?: ScriptScopeArgs["parentScope"];
    disableAutoBackground?: boolean;
    requestApproval?: import("./script-approval").RequestScriptApproval;
  },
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
  if (parentAgentId) {
    const entries = secrets.loadSecretEntries(parentAgentId);
    Object.assign(env, secrets.secretEnvironment(entries).env);
  }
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
      if (toolName === "TrustWorkspace")
        throw new Error("Call TrustWorkspace directly for human approval.");
      const serverTool = serverTools.get(toolName);
      const toolCallId = `script-${randomUUID()}`;
      const check = (input: Record<string, unknown>) =>
        manager.checkToolPermission(
          toolName,
          input,
          permissionCwd,
          permissionModeState && { ...permissionModeState },
          parentAgentId ?? undefined,
          toolContextId,
          toolCallId,
        );
      let input = JSON.parse(JSON.stringify(toolArgs)) as Record<
        string,
        unknown
      >;
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("Tool arguments must be a JSON object.");
      const permission =
        serverTool && !serverTool.requiresApproval
          ? { decision: "allow" as const, settingsError: undefined }
          : await check(input);
      if (permission.settingsError) throw new Error(permission.settingsError);
      if (permission.decision === "deny")
        throw new Error(`${toolName} is denied by permission rules.`);
      if (serverTool?.requiresApproval || permission.decision !== "allow") {
        const request = options?.requestApproval;
        if (!request)
          throw new Error(
            `${toolName} needs approval; call it directly in an interactive session.`,
          );
        const approval = await request({ toolCallId, toolName, input, signal });
        if (approval.decision !== "allow")
          throw new Error(approval.reason || `${toolName} was denied.`);
        if (approval.updatedInput) {
          input = approval.updatedInput;
          const updated = await check(input);
          if (updated.settingsError || updated.decision === "deny")
            throw new Error(
              updated.settingsError ||
                `${toolName} is denied by permission rules.`,
            );
        }
      }
      signal?.throwIfAborted();
      if (serverTool)
        return callServerTool(parentAgentId, serverTool, input, signal);
      if (builtins.has(toolName)) {
        const result = await manager.executeTool(toolName, input, {
          toolCallId,
          parentScope: options?.parentScope,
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
      return (await mcp()).callTool(toolName, input, signal ? { signal } : {});
    },
    cleanup: async () => {
      await mcpSession
        ?.then((session) => session.close())
        .catch(() => undefined);
    },
  };
}
