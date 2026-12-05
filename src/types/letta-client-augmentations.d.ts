import "@letta-ai/letta-client/resources/agents/messages";
import type { LocalCompactionSummarySource } from "@/backend/local/local-message";

declare module "@letta-ai/letta-client/resources/agents/messages" {
  interface ApprovalCreate {
    otid?: string | null;
  }

  namespace SummaryMessage {
    interface CompactionStats {
      summary_source?: LocalCompactionSummarySource;
    }
  }
}
