import { isDeepStrictEqual } from "node:util";
import type { InputCreateMessagePayload } from "@/types/input-create-message";
import { applyInputRuntimeSettings } from "./commands/runtime-start";
import { registerRuntimeExternalTools } from "./external-tools";
import type { ListenerTransport } from "./transport";
import type { ConversationRuntime, ListenerConnectionId } from "./types";

export function restoreInputRuntimeState(
  scopedRuntime: ConversationRuntime,
  connectionId: ListenerConnectionId,
  socket: ListenerTransport,
  fields: Pick<
    InputCreateMessagePayload,
    "external_tools" | "runtime_settings"
  >,
  assertTurnOwner?: () => void,
  ownsActiveTurn = false,
): Promise<void> | undefined {
  assertTurnOwner?.();
  const scope = {
    agent_id: scopedRuntime.agentId,
    conversation_id: scopedRuntime.conversationId,
  };
  const register = () => {
    assertTurnOwner?.();
    const tools = fields.external_tools;
    if (tools)
      registerRuntimeExternalTools(
        scopedRuntime.listener,
        connectionId,
        scope,
        [{ tools: tools.tools }],
        undefined,
        tools.hash,
      );
  };
  const settings = fields.runtime_settings;
  if (
    settings &&
    !isDeepStrictEqual(scopedRuntime.inputRuntimeSettings, settings)
  ) {
    const applying = applyInputRuntimeSettings(
      settings,
      {
        runtime: scopedRuntime.listener,
        socket,
        assertTurnOwner,
        ownsActiveTurn,
      },
      scope,
      scopedRuntime,
    )
      .then(register)
      .finally(() => {
        scopedRuntime.applyingInputSettings = undefined;
      });
    scopedRuntime.applyingInputSettings = applying;
    return applying;
  }
  register();
  return undefined;
}
