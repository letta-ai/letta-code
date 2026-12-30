import type {
  SessionCommandHost,
  WireMessage,
} from "@/cli/app/terminal-snapshot";
import type { ExecuteCommandResponseMessage } from "@/types/task-control-protocol";
import type { HookChange } from "@/types/terminal-customizations";

export async function manageSessionHooks(
  host: SessionCommandHost,
  change?: HookChange,
) {
  const { session } = host;
  const prev = host.state().dialog;
  if (prev?.kind === "hooks" && prev.busy) return;
  const view = prev?.kind === "hooks" ? prev.settings : undefined;
  const busy = {
    kind: "hooks" as const,
    event: change?.action === "set-disabled" ? undefined : change?.event,
    settings: view,
    busy: true,
  };
  host.update({ dialog: busy, commandOutput: undefined, error: undefined });
  const current = () => host.live() && host.state().dialog === busy;
  try {
    const result = await session.sendCommand<
      WireMessage<ExecuteCommandResponseMessage>
    >(
      {
        type: "execute_command",
        command_id: "hooks",
        hook_change: change,
        runtime: {
          agent_id: session.agentId,
          conversation_id: session.conversationId,
        },
      },
      { responseType: "execute_command_response" },
    );
    if (!result.success || !result.hooks)
      throw new Error(result.output || "Hook settings unavailable.");
    if (current())
      host.update({ dialog: { ...busy, settings: result.hooks, busy: false } });
  } catch (error) {
    if (current())
      host.update({
        dialog: {
          ...busy,
          busy: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
  }
}
