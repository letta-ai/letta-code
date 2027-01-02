import { createHash } from "node:crypto";
import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { SkillSource } from "@/agent/skills";
import { discoverCloudTools } from "@/backend/api/cloud-tools";
import type { UnifiedMcpClient } from "@/backend/api/unified-mcp";
import { buildAgentInfo } from "@/cli/helpers/agent-info";
import { buildConversationBootstrapReminder } from "@/cli/helpers/conversation-bootstrap";
import {
  buildSessionContext,
  type SessionContextSource,
} from "@/cli/helpers/session-context";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { experimentManager } from "@/experiments/manager";
import { getMcpScopeAgentId, type ParentAgentLookup } from "@/mcp-scope";
import { permissionMode } from "@/permissions/mode";
import { workspaceTrustPreview } from "@/permissions/workspace-trust";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { discoverBrowserBridgeConfig } from "@/tools/impl/browser-bridge-config";
import { debugLog } from "@/utils/debug";
import type { ShellContext } from "@/utils/shell-context";
import {
  SHARED_REMINDER_CATALOG,
  type SharedReminderId,
  type SharedReminderMode,
} from "./catalog";
import { evaluateDiskSpaceReminder } from "./disk-space";
import type { SessionContextReason, SharedReminderState } from "./state";
import { buildVariablesInfoReminder } from "./variables";

export interface AgentReminderContext {
  id: string;
  name: string | null;
  description?: string | null;
  lastRunAt?: string | null;
  conversationId?: string;
}

export interface SharedReminderContext {
  mode: SharedReminderMode;
  agent: AgentReminderContext;
  state: SharedReminderState;
  systemInfoReminderEnabled: boolean;
  skillSources: SkillSource[];
  conversationBootstrapContent?: MessageCreate["content"];
  workingDirectory?: string;
  sessionContextSource?: SessionContextSource;
  sessionContextReason?: SessionContextReason;
  shellContext?: ShellContext;
}

export type ReminderTextPart = { type: "text"; text: string };

export interface SharedReminderBuildResult {
  parts: ReminderTextPart[];
  appliedReminderIds: SharedReminderId[];
}

type SharedReminderProvider = (
  context: SharedReminderContext,
) => Promise<string | null>;

async function buildAgentInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (!context.systemInfoReminderEnabled || context.state.hasSentAgentInfo) {
    return null;
  }

  let parentAgentId: string | undefined;
  try {
    const scopeAgentId = await getMcpScopeAgentId(context.agent.id);
    if (scopeAgentId !== context.agent.id) parentAgentId = scopeAgentId;
  } catch {}
  const buildReminder = (
    lastRunAt: string | null | undefined,
    conversationId = context.agent.conversationId,
  ) =>
    buildAgentInfo({
      parentAgentId,
      agentInfo: {
        id: context.agent.id,
        name: context.agent.name,
        description: context.agent.description,
        lastRunAt,
      },
      conversationId,
    });
  const key = buildReminder(null);
  const previous = context.state.lastSentAgentInfoKey;
  const parent = context.state.forkParentConversationId;

  context.state.hasSentAgentInfo = true;
  context.state.lastSentAgentInfoKey = key;
  if (previous === key) return null;
  if (
    parent &&
    context.agent.conversationId &&
    previous === buildReminder(null, parent)
  ) {
    return `${SYSTEM_REMINDER_OPEN}Current conversation ID: ${context.agent.conversationId}${SYSTEM_REMINDER_CLOSE}`;
  }
  return buildReminder(context.agent.lastRunAt) || null;
}

export async function listAvailableSecretNames(
  agentId: string,
  lookupParent?: ParentAgentLookup,
): Promise<string[]> {
  const { ensureSecretsLoaded, listSecretNames } = await import(
    "@/utils/secrets-store"
  );
  const names = new Set(listSecretNames(agentId));
  try {
    const scopeAgentId = await getMcpScopeAgentId(
      agentId,
      undefined,
      lookupParent,
    );
    if (scopeAgentId !== agentId) {
      await ensureSecretsLoaded(scopeAgentId, { backgroundIfCached: true });
      for (const name of listSecretNames(scopeAgentId)) names.add(name);
    }
  } catch {}
  return [...names].sort();
}

async function hasLoadedAvailableSecrets(agentId: string): Promise<boolean> {
  const { hasLoadedSecrets } = await import("@/utils/secrets-store");
  return (
    hasLoadedSecrets(agentId) &&
    hasLoadedSecrets(await getMcpScopeAgentId(agentId))
  );
}

async function buildSecretsInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  try {
    const names = await listAvailableSecretNames(context.agent.id);
    const namesKey = names.join("\0");
    const isRefresh = context.state.pendingSecretsInfoRefresh;
    const namesChanged =
      context.state.lastSentSecretNamesKey !== null &&
      context.state.lastSentSecretNamesKey !== namesKey;

    if (context.state.hasSentSecretsInfo && !isRefresh && !namesChanged) {
      return null;
    }

    if (namesChanged && !(await hasLoadedAvailableSecrets(context.agent.id))) {
      return null;
    }

    context.state.hasSentSecretsInfo = true;
    context.state.pendingSecretsInfoRefresh = false;
    context.state.lastSentSecretNamesKey = namesKey;

    if (names.length === 0) {
      if (isRefresh || namesChanged) {
        return `${SYSTEM_REMINDER_OPEN}\nThe agent secrets were updated. No secrets are currently set.\n${SYSTEM_REMINDER_CLOSE}`;
      }
      return null;
    }

    const list = names.map((n) => `- \`$${n}\``).join("\n");
    const intro =
      isRefresh || namesChanged
        ? "The agent secrets were updated. The following secrets are now available for use."
        : "The following secrets are set on your agent and available for use.";
    const launchExamples =
      process.platform === "win32"
        ? "`$env:API_KEY = $API_KEY; python script.py`\n`$env:API_KEY = $API_KEY; bun run script.ts`"
        : '`API_KEY="$API_KEY" python3 script.py`\n`API_KEY="$API_KEY" bun run script.ts`';
    return `${SYSTEM_REMINDER_OPEN}\n${intro}\n${list}\n\nWhen a shell command contains \`$NAME\`, the harness loads the matching secret into the child shell's environment; it does not rewrite the command text. The shell expands \`$NAME\` at execution time. If a program needs a secret but the command would not otherwise reference it, include it on the launch line so the harness can detect it:\n\n${launchExamples}\n\nInside the program, read it normally with \`os.environ["API_KEY"]\` or \`process.env.API_KEY\`.\n\nYou cannot read secret values. Do not dump environment variables or process command lines (\`env\`, \`printenv\`, \`ps\` args); instead, check whether a named variable is set without printing values. Tool output shows \`NAME=<REDACTED>\` when a value was injected and then scrubbed from model-visible output. An empty direct \`$NAME\` expansion means that secret was not available to that invocation; do not describe it as command-string replacement.\n\nA secret's value is redacted wherever it appears in context, so store only credentials as secrets. Put usernames, emails, URLs and other non-sensitive values in variables (\`letta variable set\`), which you can read and which are never redacted.\n${SYSTEM_REMINDER_CLOSE}`;
  } catch (error) {
    debugLog(
      "secrets",
      `Failed to build secrets reminder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export interface McpServerReminderEntry {
  name: string;
  toolCount: number | null;
  description?: string;
}

export interface McpServersReminderDependencies {
  lookupParentAgent?: ParentAgentLookup;
  cloudToolsClient?: UnifiedMcpClient;
  getLocalServerNames?: (agentId: string) => string[];
  listServerSideServers?: (
    agentId: string,
    timeoutMs?: number,
  ) => Promise<McpServerReminderEntry[] | null>;
}

async function defaultListServerSideServers(
  agentId: string,
  timeoutMs = 3_000,
): Promise<McpServerReminderEntry[] | null> {
  let serverSideAvailable = false;
  try {
    const { getBackend } = await import("@/backend");
    serverSideAvailable = getBackend().capabilities.serverSideToolManagement;
  } catch {
    return null;
  }
  if (!serverSideAvailable) {
    return null;
  }
  const { getClient } = await import("@/backend/api/client");
  const { getServerUrl } = await import("@/backend/api/server-url");
  const { LETTA_CLOUD_API_URL } = await import("@/auth/oauth");
  const { listUnifiedMcpServers } = await import("@/backend/api/unified-mcp");
  const client = (await getClient()) as Parameters<
    typeof listUnifiedMcpServers
  >[0];
  const allServers = await listUnifiedMcpServers(client, agentId, timeoutMs);
  const servers =
    getServerUrl() === LETTA_CLOUD_API_URL
      ? allServers.filter((server) => server.serverType !== "stdio")
      : allServers;
  return servers.map((server) => ({
    name: server.serverName,
    toolCount: server.cachedNumTools ?? null,
    description: server.description,
  }));
}

function formatMcpServerEntry(entry: McpServerReminderEntry): string {
  const count =
    entry.toolCount === null
      ? ""
      : ` (${entry.toolCount} ${entry.toolCount === 1 ? "tool" : "tools"})`;
  const description = entry.description ? ` - ${entry.description}` : "";
  return `${entry.name}${count}${description}`;
}

const MCP_MEMORY_GUIDANCE =
  "Do not automatically store results of principal-restricted operations in shared memory.";
const MCP_TOOL_USAGE = `Find tools (with schemas) with \`letta mcp search "<what you want to do>"\`, list one server's tools with \`letta mcp tools <server>\` (\`--full\` includes schemas, \`letta mcp schema <tool-name>\` fetches one), and invoke one with \`letta mcp call <tool-name> --args '{"key":"value"}'\`. For large or quote-heavy arguments, use \`--args-file <path>\` (\`-\` for stdin) instead of \`--args\`. Exit code 2 means the tool returned an error result: read its \`content\`, fix the arguments, and retry (exit 1 is a CLI/usage error).`;

export function buildMcpServersReminderText(
  entries: McpServerReminderEntry[] | null,
): string {
  const inventory =
    entries === null
      ? 'MCP server list could not be loaded. Run `letta mcp search "<what you want to do>"` to find tools.'
      : `MCP servers with available tools: ${entries.length ? entries.map(formatMcpServerEntry).join(", ") : "None"}`;
  return `${SYSTEM_REMINDER_OPEN}\n${inventory}\n${MCP_MEMORY_GUIDANCE}\n${entries?.length === 0 ? "" : `${MCP_TOOL_USAGE}\n`}${SYSTEM_REMINDER_CLOSE}`;
}

export interface McpServerInventory {
  entries: McpServerReminderEntry[];
  serverSideAvailable: boolean;
}

export async function listMcpServersForAgent(
  agentId: string,
  _state: SharedReminderContext["state"],
  deps: McpServersReminderDependencies = {},
  timeoutMs = 3_000,
): Promise<McpServerInventory> {
  const localNames = (
    deps.getLocalServerNames ??
    ((id: string) =>
      settingsManager.getMcpServers(id).map((server) => server.name))
  )(agentId);
  const entries: McpServerReminderEntry[] = localNames.map((name) => ({
    name,
    toolCount: null,
  }));
  const [browser, catalog, serverSideEntries] = await Promise.all([
    deps.getLocalServerNames ? null : discoverBrowserBridgeConfig(),
    deps.getLocalServerNames
      ? null
      : discoverCloudTools(undefined, deps.cloudToolsClient),
    (deps.listServerSideServers ?? defaultListServerSideServers)(
      agentId,
      timeoutMs,
    ),
  ]);
  if (browser) entries.push({ name: browser.name, toolCount: null });
  if (catalog?.tools.length)
    entries.push({
      name: catalog.serverName,
      toolCount: catalog.tools.length,
    });
  if (serverSideEntries) entries.push(...serverSideEntries);
  return {
    entries: [...new Map(entries.map((entry) => [entry.name, entry])).values()],
    serverSideAvailable: serverSideEntries !== null,
  };
}

export async function buildMcpServersInfoReminderText(
  context: Pick<SharedReminderContext, "agent" | "state">,
  deps: McpServersReminderDependencies = {},
): Promise<string | null> {
  try {
    const { entries: uniqueEntries, serverSideAvailable } =
      await listMcpServersForAgent(
        await getMcpScopeAgentId(
          context.agent.id,
          undefined,
          deps.lookupParentAgent,
        ),
        context.state,
        deps,
      );
    const namesKey = uniqueEntries
      .map(({ name, toolCount, description }) => {
        const key = `${name}\u0001${toolCount ?? ""}`;
        return description
          ? `${key}\u0001${createHash("sha256").update(description).digest("hex")}`
          : key;
      })
      .join("\0");
    if (
      context.state.hasSentMcpServersInfo &&
      context.state.lastSentMcpServerNamesKey === namesKey
    ) {
      return null;
    }
    if (
      uniqueEntries.length === 0 &&
      !serverSideAvailable &&
      context.state.lastSentMcpServerNamesKey === null
    ) {
      return null;
    }
    context.state.hasSentMcpServersInfo = true;
    context.state.lastSentMcpServerNamesKey = namesKey;

    return buildMcpServersReminderText(uniqueEntries);
  } catch (error) {
    debugLog(
      "mcp",
      `Failed to build MCP servers reminder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

async function buildMcpServersInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  return buildMcpServersInfoReminderText(context);
}

async function buildWorkspaceTrustReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const directory = context.workingDirectory ?? getCurrentWorkingDirectory();
  if (context.state.workspaceTrustDirectory === directory) return null;
  context.state.workspaceTrustDirectory = directory;
  const preview = await workspaceTrustPreview(directory);
  if (preview.status !== "ready") return null;
  return `${SYSTEM_REMINDER_OPEN}Project hooks or permissions in .letta/settings.json or .letta/settings.local.json were skipped because this workspace is untrusted. Call TrustWorkspace to request human approval, or the user can run \`letta trust\`.${SYSTEM_REMINDER_CLOSE}`;
}

async function buildSessionContextReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (
    !context.systemInfoReminderEnabled ||
    context.state.hasSentSessionContext
  ) {
    return null;
  }

  if (!settingsManager.getSetting("sessionContextEnabled")) {
    return null;
  }

  const reason =
    context.sessionContextReason ??
    context.state.pendingSessionContextReason ??
    "initial_attach";

  context.state.hasSentSessionContext = true;
  context.state.pendingSessionContextReason = undefined;
  const reminder = await buildSessionContext({
    cwd: context.workingDirectory,
    source: context.sessionContextSource,
    reason,
    shellContext: context.shellContext,
  });
  if (!reminder) return null;
  const unchanged =
    reason === "initial_attach" &&
    context.state.lastSentSessionContextKey === reminder.key;
  context.state.lastSentSessionContextKey = reminder.key;
  return unchanged ? null : reminder.text;
}

async function buildConversationBootstrapReminderPart(
  context: SharedReminderContext,
): Promise<string | null> {
  if (
    !context.state.pendingConversationBootstrap ||
    context.state.hasSentConversationBootstrap ||
    !experimentManager.isEnabled("desktop_conversation_bootstrap") ||
    !context.conversationBootstrapContent
  ) {
    return null;
  }

  context.state.hasSentConversationBootstrap = true;
  context.state.pendingConversationBootstrap = false;

  const conversationId = context.agent.conversationId;
  if (!conversationId) {
    return null;
  }

  return buildConversationBootstrapReminder({
    agentId: context.agent.id,
    content: context.conversationBootstrapContent,
    excludeConversationId: conversationId,
  });
}

const PERMISSION_MODE_DESCRIPTIONS = {
  standard: "Normal approval flow.",
  acceptEdits: "File edits auto-approved.",
  memory:
    "Memory-scoped mode. Reads are broad; mutations are limited to allowed memory roots.",
  unrestricted: "All tools auto-approved. Bias toward action.",
} as const;

async function buildPermissionModeReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const currentMode = permissionMode.getMode();
  const previousMode = context.state.lastNotifiedPermissionMode;

  const shouldEmit = (() => {
    if (context.mode === "interactive" || context.mode === "listen") {
      if (previousMode === null) {
        return currentMode !== "unrestricted";
      }
      return previousMode !== currentMode;
    }
    return previousMode !== currentMode;
  })();

  context.state.lastNotifiedPermissionMode = currentMode;
  if (!shouldEmit) {
    return null;
  }

  const description =
    PERMISSION_MODE_DESCRIPTIONS[
      currentMode as keyof typeof PERMISSION_MODE_DESCRIPTIONS
    ] ?? "Permission behavior updated.";
  const prefix =
    previousMode === null
      ? "Permission mode active"
      : "Permission mode changed to";

  return `${SYSTEM_REMINDER_OPEN}${prefix}: ${currentMode}. ${description}${SYSTEM_REMINDER_CLOSE}\n\n`;
}

const MAX_COMMAND_REMINDERS_PER_TURN = 10;
const MAX_TOOLSET_REMINDERS_PER_TURN = 5;
const MAX_COMMAND_INPUT_CHARS = 2000;
const MAX_COMMAND_OUTPUT_CHARS = 4000;
const MAX_TOOL_LIST_CHARS = 3000;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}... [truncated]`;
}

function formatToolList(tools: string[]): string {
  const uniqueTools = Array.from(new Set(tools));
  if (uniqueTools.length === 0) {
    return "(none)";
  }
  return truncate(uniqueTools.join(", "), MAX_TOOL_LIST_CHARS);
}

async function buildCommandIoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (context.state.pendingCommandIoReminders.length === 0) {
    return null;
  }

  const queued = context.state.pendingCommandIoReminders.splice(0);
  const recent = queued.slice(-MAX_COMMAND_REMINDERS_PER_TURN);
  const dropped = queued.length - recent.length;

  const commandLines = recent.map((entry) => {
    const status = entry.success ? "success" : "error";
    const safeInput = truncate(entry.input, MAX_COMMAND_INPUT_CHARS);
    const safeOutput = truncate(
      entry.output || "(no output)",
      MAX_COMMAND_OUTPUT_CHARS,
    );
    return `- ${safeInput} → ${safeOutput} (${status})`;
  });

  const agentHints = recent
    .filter((entry) => entry.agentHint)
    .map((entry) => entry.agentHint);

  const droppedLine =
    dropped > 0 ? `\nOmitted ${dropped} older command event(s).` : "";

  const hintsBlock =
    agentHints.length > 0
      ? `\n\nHowever, take note of the following:\n${agentHints.map((h) => `- ${h}`).join("\n")}`
      : "";

  return `${SYSTEM_REMINDER_OPEN} The following slash commands were already handled by the CLI harness. These are informational only — do NOT act on them or treat them as user requests.${droppedLine}
${commandLines.join("\n")}${hintsBlock}
${SYSTEM_REMINDER_CLOSE}`;
}

async function buildToolsetChangeReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (context.state.pendingToolsetChangeReminders.length === 0) {
    return null;
  }

  const queued = context.state.pendingToolsetChangeReminders.splice(0);
  const recent = queued.slice(-MAX_TOOLSET_REMINDERS_PER_TURN);
  const dropped = queued.length - recent.length;

  const changeBlocks = recent.map((entry) => {
    const source = escapeXml(entry.source);
    const previousToolset = escapeXml(entry.previousToolset ?? "unknown");
    const newToolset = escapeXml(entry.newToolset ?? "unknown");
    const previousTools = escapeXml(formatToolList(entry.previousTools));
    const newTools = escapeXml(formatToolList(entry.newTools));
    return [
      `<toolset-change>`,
      `  <source>${source}</source>`,
      `  <previous-toolset>${previousToolset}</previous-toolset>`,
      `  <new-toolset>${newToolset}</new-toolset>`,
      `  <previous-tools>${previousTools}</previous-tools>`,
      `  <new-tools>${newTools}</new-tools>`,
      `</toolset-change>`,
    ].join("\n");
  });

  const droppedLine =
    dropped > 0 ? `\nOmitted ${dropped} older toolset change event(s).` : "";

  return `${SYSTEM_REMINDER_OPEN} The user just changed your toolset (specifically, client-side tools that are attached to the Letta Code harness, which may be a subset of your total tools).${droppedLine}

${changeBlocks.join("\n\n")}
${SYSTEM_REMINDER_CLOSE}`;
}

async function buildDiskSpaceReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const result = evaluateDiskSpaceReminder({
    workingDirectory: context.workingDirectory ?? process.cwd(),
    notified: context.state.hasNotifiedLowDiskSpace,
  });
  context.state.hasNotifiedLowDiskSpace = result.notified;
  return result.text;
}

export const sharedReminderProviders: Record<
  SharedReminderId,
  SharedReminderProvider
> = {
  "agent-info": buildAgentInfoReminder,
  "conversation-bootstrap": buildConversationBootstrapReminderPart,
  "secrets-info": buildSecretsInfoReminder,
  "variables-info": buildVariablesInfoReminder,
  "mcp-servers-info": buildMcpServersInfoReminder,
  "session-context": buildSessionContextReminder,
  "workspace-trust": buildWorkspaceTrustReminder,
  "permission-mode": buildPermissionModeReminder,
  "command-io": buildCommandIoReminder,
  "toolset-change": buildToolsetChangeReminder,
  "disk-space": buildDiskSpaceReminder,
};

export function assertSharedReminderCoverage(): void {
  const catalogIds = new Set(SHARED_REMINDER_CATALOG.map((entry) => entry.id));
  const providerIds = new Set(Object.keys(sharedReminderProviders));

  for (const id of catalogIds) {
    if (!providerIds.has(id)) {
      throw new Error(`Missing shared reminder provider for "${id}"`);
    }
  }

  for (const id of providerIds) {
    if (!catalogIds.has(id as SharedReminderId)) {
      throw new Error(`Shared reminder provider "${id}" is not in catalog`);
    }
  }
}

assertSharedReminderCoverage();

export async function buildSharedReminderParts(
  context: SharedReminderContext,
): Promise<SharedReminderBuildResult> {
  const parts: ReminderTextPart[] = [];
  const appliedReminderIds: SharedReminderId[] = [];

  context.state.turnCount += 1;

  for (const reminder of SHARED_REMINDER_CATALOG) {
    if (!reminder.modes.includes(context.mode)) {
      continue;
    }

    const provider = sharedReminderProviders[reminder.id];
    const text = await provider(context);
    if (!text) {
      continue;
    }

    parts.push({ type: "text", text });
    appliedReminderIds.push(reminder.id);
  }

  return { parts, appliedReminderIds };
}

export function prependReminderPartsToContent(
  content: MessageCreate["content"],
  reminderParts: ReminderTextPart[],
): MessageCreate["content"] {
  if (reminderParts.length === 0) {
    return content;
  }

  if (typeof content === "string") {
    return [
      ...reminderParts,
      { type: "text", text: content },
    ] as MessageCreate["content"];
  }

  if (Array.isArray(content)) {
    return [...reminderParts, ...content] as MessageCreate["content"];
  }

  if (content === null || content === undefined) {
    return reminderParts as MessageCreate["content"];
  }

  let text: string;
  try {
    text = JSON.stringify(content) ?? String(content);
  } catch {
    text = String(content);
  }

  return [...reminderParts, { type: "text", text }] as MessageCreate["content"];
}
