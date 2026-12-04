import type { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
export async function listPickerAgents(
  management: Pick<LettaAgentClient, "agents"> | undefined,
  after?: string | null,
  query?: string,
) {
  if (!management) throw new Error("Session management unavailable");
  const agents = await management.agents.list({
    limit: 20,
    after: after ?? undefined,
    query,
    order: "desc",
    orderBy: "lastRunCompletion",
  });
  return {
    agents: agents.map(
      ({ id, name, description, model, last_run_completion }) => ({
        id,
        name,
        description,
        model,
        last_run_completion,
      }),
    ),
    nextCursor: agents.length === 20 ? (agents.at(-1)?.id ?? null) : null,
  };
}
