import { apiRequest } from "./request";

export const INHERIT_PARENT_MODEL = "inherit";

export interface EphemeralConversationCreateBody {
  [key: string]: unknown;
  model: string;
  system: string;
  model_settings?: Record<string, unknown>;
  context_window_limit?: number | null;
  parent_agent_id?: string | null;
  is_subagent?: boolean;
  name?: string;
  summary?: string;
  tags?: string[];
  hidden?: boolean;
}

export interface EphemeralConversation {
  id: string;
  agent_id: null;
  model?: string | null;
  context_window_limit: number | null;
}

export async function createEphemeralConversation(
  body: EphemeralConversationCreateBody,
  options?: { signal?: AbortSignal; actingUserId?: string | null },
): Promise<EphemeralConversation> {
  const { model, ...rest } = body;
  return apiRequest<EphemeralConversation>(
    "POST",
    "/v1/conversations/ephemeral",
    model === INHERIT_PARENT_MODEL && body.parent_agent_id ? rest : body,
    options,
  );
}
