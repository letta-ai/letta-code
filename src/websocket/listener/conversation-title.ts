import { ACTING_USER_ID_ENV, ACTING_USER_ID_HEADER } from "@/agent/acting-user";
import { getModelHandleFromAgent } from "@/agent/subagents/subagent-model";
import { getBackend } from "@/backend";
import { listProviders } from "@/backend/api/providers";
import {
  generateConversationTitleFromSummary,
  getConversationTitleSettings,
  listConversationTitleMessages,
} from "@/cli/helpers/conversation-title";
import {
  buildByokProviderAliases,
  isByokHandleForSelector,
} from "@/providers/byok-providers";
import { debugWarn } from "@/utils/debug";

export async function titleUntitledConversation(
  conversationId: string,
  actingUserId: string | null | undefined = process.env[ACTING_USER_ID_ENV],
): Promise<void> {
  if (conversationId === "default" || !getConversationTitleSettings().enabled)
    return;
  try {
    const backend = getBackend();
    if (backend.capabilities.localModelCatalog) return;
    const options =
      actingUserId === undefined
        ? undefined
        : { headers: { [ACTING_USER_ID_HEADER]: actingUserId } };
    const conversation = await backend.retrieveConversation(
      conversationId,
      options,
    );
    if (conversation.summary?.trim()) return;
    const messages = await listConversationTitleMessages(
      backend,
      conversationId,
      options,
    );
    if (!messages.length) return;
    const model = getModelHandleFromAgent(conversation);
    const summaryModel =
      model &&
      isByokHandleForSelector(
        model,
        buildByokProviderAliases(await listProviders({ actingUserId })),
      )
        ? model
        : undefined;
    const title = await generateConversationTitleFromSummary(
      conversationId,
      messages,
      summaryModel,
      actingUserId,
    );
    if (!title) return;
    const latest = await backend.retrieveConversation(conversationId, options);
    if (latest.summary?.trim()) return;
    await backend.updateConversation(
      conversationId,
      { summary: title },
      options,
    );
  } catch (error) {
    debugWarn("title", `Failed to title conversation: ${error}`);
  }
}
