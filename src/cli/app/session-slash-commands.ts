import { isLocalAgentId } from "@/agent/agent-id";
import { manageSessionHooks } from "@/cli/app/session-hooks";
import { runSecretCommand } from "@/cli/app/session-secrets";
import { switchSessionToolset } from "@/cli/app/session-toolsets";
import { projectAvailableSkills } from "@/cli/app/terminal-commands";
import type {
  SessionCommandHost,
  SessionDialog,
  Skill,
  WireMessage,
} from "@/cli/app/terminal-snapshot";
import type {
  CommandSearchResult,
  ConnectProviderResponseMessage,
  DisconnectProviderResponseMessage,
  ExecuteCommandResponseMessage,
  ListConnectProvidersResponseMessage,
} from "@/types/protocol_v2";

export type ProviderChange =
  | {
      action: "connect";
      providerId: string;
      fields: Record<string, string>;
      authMethodId?: string;
    }
  | { action: "disconnect"; providerId: string };

type ConnectDialog = Extract<SessionDialog, { kind: "connect" }>;

const REMOVED_COMMANDS = ["reflection", "clear-messages", "set-max-context"];

function show(host: SessionCommandHost, commandOutput: string) {
  if (host.live()) host.update({ commandOutput, error: undefined });
}

function connectDialog(host: SessionCommandHost): ConnectDialog | undefined {
  const dialog = host.state().dialog;
  return dialog?.kind === "connect" ? dialog : undefined;
}

async function executeServerCommand(
  host: SessionCommandHost,
  id: string,
  args?: string,
) {
  const { session } = host;
  const result = await session.sendCommand<
    WireMessage<ExecuteCommandResponseMessage>
  >(
    {
      type: "execute_command",
      command_id: id,
      args,
      runtime: {
        agent_id: session.agentId,
        conversation_id: session.conversationId,
      },
    },
    {
      responseType: "execute_command_response",
      ...((id === "mods" || id === "statusline") && {
        timeoutMs: 60 * 60 * 1000,
      }),
    },
  );
  if (!host.live()) return undefined;
  if (!result.success) throw new Error(String(result.output));
  return result;
}

export async function runServerCommand(
  host: SessionCommandHost,
  id: string,
  args?: string,
): Promise<void> {
  if (REMOVED_COMMANDS.includes(id)) throw new Error(`Unknown command: ${id}`);
  const result = await executeServerCommand(host, id, args);
  if (!result) return;
  if (id !== "fork" || !result.conversation_id)
    return show(host, String(result.output));
  host.switchTarget(result.conversation_id);
  host.update({ commandOutput: String(result.output), error: undefined });
}

async function searchMessages(host: SessionCommandHost, query: string) {
  if (!query) return host.update({ dialog: { kind: "search", query } });
  host.update({ dialog: { kind: "search", query, loading: true } });
  try {
    const result = await executeServerCommand(host, "search", query);
    if (!result || host.state().dialog?.kind !== "search") return;
    host.update({
      dialog: { kind: "search", query, results: result.search_results ?? [] },
      error: undefined,
    });
  } catch (error) {
    if (host.live()) host.update({ dialog: undefined });
    throw error;
  }
}

export function openSearchResult(
  host: SessionCommandHost,
  result: CommandSearchResult,
) {
  const { session } = host;
  host.update({ dialog: undefined });
  const conversation =
    result.conversation_id && result.conversation_id !== "default"
      ? result.conversation_id
      : undefined;
  const target = conversation ?? result.agent_id;
  if (!target) return;
  const current =
    session.conversationId && session.conversationId !== "default"
      ? session.conversationId
      : session.agentId;
  if (target === current) return show(host, "Already on this conversation");
  host.switchTarget(target);
}

async function openConnect(host: SessionCommandHost, provider?: string) {
  const { session } = host;
  if (session.agentId && !isLocalAgentId(session.agentId))
    return show(
      host,
      "Letta Cloud provider keys are managed with letta connect <provider> on the app-server host.",
    );
  host.update({
    dialog: { kind: "connect", provider, busy: "Loading providers…" },
    commandOutput: undefined,
  });
  try {
    const result = await session.sendCommand<
      WireMessage<ListConnectProvidersResponseMessage>
    >(
      { type: "list_connect_providers", target: "local" },
      { responseType: "list_connect_providers_response" },
    );
    if (!result.success)
      throw new Error(result.error ?? "Provider listing unavailable");
    if (host.live() && connectDialog(host))
      host.update({
        dialog: { kind: "connect", provider, providers: result.providers },
      });
  } catch (error) {
    if (host.live()) host.update({ dialog: undefined });
    throw error;
  }
}

export async function changeProvider(
  host: SessionCommandHost,
  change: ProviderChange,
): Promise<void> {
  const dialog = connectDialog(host);
  if (!dialog || dialog.busy) return;
  const entry = dialog.providers?.find((item) => item.id === change.providerId);
  const name = entry?.display_name ?? change.providerId;
  const connecting = change.action === "connect";
  host.update({
    dialog: {
      ...dialog,
      busy: `${connecting ? "Connecting" : "Disconnecting"} ${name}…`,
      error: undefined,
    },
  });
  try {
    const providerName = entry?.connected.provider_name;
    const result = await host.session.sendCommand<
      WireMessage<
        ConnectProviderResponseMessage | DisconnectProviderResponseMessage
      >
    >(
      change.action === "connect"
        ? {
            type: "connect_provider",
            target: "local",
            provider_id: change.providerId,
            fields: change.fields,
            ...(change.authMethodId
              ? { auth_method_id: change.authMethodId }
              : {}),
          }
        : {
            type: "disconnect_provider",
            target: "local",
            provider_id: change.providerId,
            ...(providerName ? { provider_name: providerName } : {}),
          },
      { responseType: `${change.action}_provider_response` },
    );
    if (!host.live()) return;
    if (!result.success)
      throw new Error(result.error ?? `Could not ${change.action} ${name}`);
    host.refreshModels();
    host.update({
      dialog: undefined,
      commandOutput: connecting
        ? `Connected ${name}. Use /model to choose one of its models.`
        : `Disconnected ${name}.`,
      error: undefined,
    });
  } catch (error) {
    if (host.live() && connectDialog(host))
      host.update({
        dialog: {
          ...dialog,
          busy: undefined,
          error: error instanceof Error ? error.message : String(error),
        },
      });
  }
}

async function loadSkills(host: SessionCommandHost) {
  const device = await host.session.getDeviceStatus();
  if (!host.live()) return;
  const previous = host.state().skills;
  if (
    Array.isArray(device.raw?.supported_commands) &&
    !device.raw.supported_commands.includes("skills")
  ) {
    host.update({
      skills: projectAvailableSkills(
        device.raw.current_available_skills,
        previous,
      ),
    });
    return;
  }
  const result = await executeServerCommand(host, "skills");
  if (!result) return;
  const entries: Skill[] = JSON.parse(result.output);
  const retained =
    previous?.filter(
      (old) =>
        !old.enabled && !entries.some((skill) => skill.path === old.path),
    ) ?? [];
  host.update({ skills: [...entries, ...retained], error: undefined });
}

export async function runSessionCommand(
  host: SessionCommandHost,
  id: string,
  args?: string,
): Promise<boolean> {
  switch (id) {
    case "skills":
      await loadSkills(host);
      return true;
    case "hooks":
      await manageSessionHooks(host);
      return true;
    case "toolset":
      if (!args) host.update({ dialog: { kind: "toolset" } });
      else {
        host.update({ dialog: undefined });
        const raw = host.state().device?.raw;
        const output = await switchSessionToolset(host.session, raw, args);
        await host.session.getDeviceStatus().catch(() => undefined);
        show(host, output);
      }
      return true;
    case "secret":
      show(host, await runSecretCommand(host.session, args));
      return true;
    case "connect":
      await openConnect(host, args);
      return true;
    case "exit":
      host.update({ exitMessage: "See ya!" });
      return true;
    case "mcp":
      show(
        host,
        "Run letta mcp --help on the computer running the app server.",
      );
      return true;
    case "search":
      await searchMessages(host, args ?? "");
      return true;
    case "feedback":
      if (args) return false;
      host.update({ dialog: { kind: "feedback" } });
      return true;
    default:
      return false;
  }
}
