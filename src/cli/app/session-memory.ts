import type { LettaCodeSession } from "@letta-ai/letta-agent-sdk";
import type { MemoryFileEntry } from "@/types/protocol_v2";

export async function readSessionMemoryFile(
  session: LettaCodeSession,
  path: string,
): Promise<string> {
  const result = await session.sendCommand(
    {
      type: "read_memory_file",
      agent_id: session.agentId,
      path,
      encoding: "utf8",
    },
    { responseType: "read_memory_file_response" },
  );
  if (!result.success) throw new Error(String(result.error));
  return String(result.content ?? "");
}

export async function listSessionMemory(
  session: LettaCodeSession,
  agentId: string,
): Promise<MemoryFileEntry[]> {
  const entries: MemoryFileEntry[] = [];
  const result = await session.sendCommand(
    { type: "list_memory", include_frontmatter: true, agent_id: agentId },
    {
      predicate: (message) => {
        if (message.type !== "list_memory_response") return false;
        if (Array.isArray(message.entries))
          for (const entry of message.entries) entries.push(entry);
        return message.done === true || message.success === false;
      },
    },
  );
  if (result.success === false) throw new Error(String(result.error));
  return entries;
}
