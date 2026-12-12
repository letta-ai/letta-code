import type { LettaCodeSession } from "@letta-ai/letta-agent-sdk";
import type { WireMessage } from "@/cli/app/terminal-snapshot";
import type { UpdateToolsetResponseMessage } from "@/types/protocol_v2";
import { isRecord } from "@/utils/type-guards";

export type ToolsetChoice = { id: string; label: string; description: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function sessionToolsets(raw?: Record<string, unknown>) {
  const listed = Array.isArray(raw?.available_toolsets)
    ? raw.available_toolsets
    : [];
  const options: ToolsetChoice[] = listed.flatMap((option: unknown) =>
    isRecord(option) && typeof option.id === "string"
      ? [
          {
            id: option.id,
            label: text(option.label) ?? option.id,
            description: text(option.description) ?? "",
          },
        ]
      : [],
  );
  return {
    options,
    current: text(raw?.current_toolset),
    preference: text(raw?.current_toolset_preference),
  };
}

export async function switchSessionToolset(
  session: LettaCodeSession,
  raw: Record<string, unknown> | undefined,
  value: string,
): Promise<string> {
  const { options } = sessionToolsets(raw);
  const wanted = value.trim().toLowerCase();
  const option = options.find(
    (choice) => choice.id === wanted || choice.label.toLowerCase() === wanted,
  );
  if (!option)
    throw new Error(
      options.length
        ? `Unknown toolset "${value}". Choose one of: ${options.map((choice) => choice.id).join(", ")}`
        : "This app server does not report toolsets",
    );
  const result = await session.sendCommand<
    WireMessage<UpdateToolsetResponseMessage>
  >(
    {
      type: "update_toolset",
      runtime: {
        agent_id: session.agentId,
        conversation_id: session.conversationId,
      },
      toolset_preference: option.id,
    },
    { responseType: "update_toolset_response" },
  );
  if (!result.success) throw new Error(result.error ?? "Toolset update failed");
  const active =
    options.find((choice) => choice.id === result.current_toolset)?.label ??
    result.current_toolset ??
    option.label;
  return option.id === "auto"
    ? `Toolset mode set to auto (currently ${active}).`
    : `Switched toolset to ${active} (manual override).`;
}
