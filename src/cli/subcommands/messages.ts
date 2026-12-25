import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getBackend } from "@/backend";
import { searchMessagesForBackend } from "@/backend/message-search";
import { settingsManager } from "@/settings-manager";
import { extractTaskNotificationsForDisplay } from "@/utils/task-notifications";
import { readMessageStatus } from "./message-status";

type SearchMode = "vector" | "fts" | "hybrid";
type ListOrder = "asc" | "desc";

type MessagesSubcommandDeps = {
  initializeSettings?: () => Promise<void>;
  getBackend?: () => Pick<
    ReturnType<typeof getBackend>,
    | "listAgentMessages"
    | "listConversationMessages"
    | "capabilities"
    | "retrieveConversation"
  >;
  searchMessagesForBackend?: typeof searchMessagesForBackend;
  readMessageStatus?: typeof readMessageStatus;
};

type TranscriptMessage = {
  id?: string;
  date?: string;
  message_type?: string;
  content?: unknown;
  reasoning?: string;
  tool_calls?: Array<{
    tool_call_id?: string;
    name?: string;
    arguments?: string;
  }>;
  tool_call?: {
    tool_call_id?: string;
    name?: string;
    arguments?: string;
  };
  tool_call_id?: string;
  status?: string;
  tool_return?: unknown;
  func_response?: unknown;
  tool_returns?: Array<{
    tool_call_id?: string;
    status?: string;
    tool_return?: unknown;
    func_response?: unknown;
  }>;
};

function printUsage(): void {
  console.log(
    `
Usage:
  letta messages search --query <text> [options]
  letta messages list [options]
  letta messages transcript --conversation <id> [options]
  letta messages status --conversation <id> [--agent <id>]

Search options:
  --query <text>        Search query (required)
  --mode <mode>         Search mode: vector, fts, hybrid (default: fts locally, hybrid on Cloud)
  --start-date <date>   Filter messages after this date (ISO format)
  --end-date <date>     Filter messages before this date (ISO format)
  --limit <n>           Max results (default: 10)
  --all-agents          Search all agents, not just current agent
  --agent <id>          Explicit agent ID (overrides LETTA_AGENT_ID)
  --agent-id <id>       Alias for --agent
  --conversation <id>   Conversation ID to search; "default" requires an agent
  --conversation-id <id> Alias for --conversation

List options:
  --agent <id>          Agent ID (overrides LETTA_AGENT_ID)
  --agent-id <id>       Alias for --agent
  --conversation <id>   Conversation ID to list (default: default)
  --conversation-id <id> Alias for --conversation
  --after <message-id>  Cursor: get messages after this ID
  --before <message-id> Cursor: get messages before this ID
  --order <asc|desc>    Sort order (default: desc = newest first)
  --limit <n>           Max matching results (default: 20)
  --max-pages <n>       Max pages to scan (default: 200)
  --include-errors     Include messages from failed steps
  --start-date <date>   Include messages on or after this date (ISO format)
  --end-date <date>     Include messages on or before this date (ISO format)

Transcript options:
  --conversation <id>    Conversation ID to export (required)
  --conversation-id <id> Alias for --conversation
  --agent <id>           Required when conversation is "default"
  --agent-id <id>        Alias for --agent
  --limit <n>            Page size while fetching (default: 100)
  --max-pages <n>        Max pagination pages to fetch (default: 200)
  --include-errors      Include messages from failed steps
  Output includes truncated=true when the page limit is reached.
  --out <path>           Write transcript text to file
  --output <path>        Alias for --out

Notes:
  - Output is JSON only.
  - Use --compact with search or list for up to 500 characters per message preview.
  - Uses CLI auth; override with LETTA_API_KEY/LETTA_BASE_URL if needed.
  - For agent-to-agent messaging, use: letta -p --from-agent <sender-id> --agent <target-id> "message"
`.trim(),
  );
}

function parseLimit(value: unknown, fallback: number): number {
  if (typeof value !== "string" || value.length === 0) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function parseMode(value: unknown): SearchMode | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "vector" || value === "fts" || value === "hybrid") {
    return value;
  }
  return undefined;
}

function parseOrder(value: unknown): ListOrder | undefined {
  if (typeof value === "string" && (value === "asc" || value === "desc")) {
    return value;
  }
  return undefined;
}

function getAgentId(agentFromArgs?: string, agentIdFromArgs?: string): string {
  return agentFromArgs || agentIdFromArgs || process.env.LETTA_AGENT_ID || "";
}

function pageItems<T>(page: unknown): T[] {
  if (Array.isArray(page)) return page as T[];
  if (page && typeof page === "object") {
    const maybePage = page as {
      getPaginatedItems?: () => T[];
      items?: T[];
    };
    if (typeof maybePage.getPaginatedItems === "function") {
      return maybePage.getPaginatedItems();
    }
    if (Array.isArray(maybePage.items)) {
      return maybePage.items;
    }
  }
  return [];
}

function renderText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";

  return value
    .map((part) => {
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "text" &&
        "text" in part
      ) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function compactPreview(text: string): string {
  const { cleanedText, notifications } =
    extractTaskNotificationsForDisplay(text);
  const preview = [cleanedText, ...notifications].filter(Boolean).join("\n");
  const characters = Array.from(preview.slice(0, 1002));
  return characters.length > 500
    ? `${characters.slice(0, 499).join("")}…`
    : preview;
}

function compactMessage(
  message: TranscriptMessage & {
    message_id?: string;
    created_at?: string;
    agent_id?: string | null;
    conversation_id?: string | null;
  },
) {
  return {
    id: message.id,
    message_id: message.message_id,
    date: message.date,
    created_at: message.created_at,
    message_type: message.message_type,
    agent_id: message.agent_id,
    conversation_id: message.conversation_id,
    tool_call_id: message.tool_call_id,
    status: message.status,
    content: compactPreview(
      renderText(message.content) ||
        message.reasoning ||
        renderText(message.tool_return ?? message.func_response),
    ),
  };
}

const MESSAGES_OPTIONS = {
  help: { type: "boolean", short: "h" },
  query: { type: "string" },
  mode: { type: "string" },
  "start-date": { type: "string" },
  "end-date": { type: "string" },
  limit: { type: "string" },
  compact: { type: "boolean" },
  "all-agents": { type: "boolean" },
  agent: { type: "string" },
  "agent-id": { type: "string" },
  after: { type: "string" },
  before: { type: "string" },
  order: { type: "string" },
  conversation: { type: "string" },
  "conversation-id": { type: "string" },
  "max-pages": { type: "string" },
  "include-errors": { type: "boolean" },
  out: { type: "string" },
  output: { type: "string" },
} as const;

function parseMessagesArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    options: MESSAGES_OPTIONS,
    strict: true,
    allowPositionals: true,
  });
}

export async function runMessagesSubcommand(
  argv: string[],
  deps: MessagesSubcommandDeps = {},
): Promise<number> {
  let parsed: ReturnType<typeof parseMessagesArgs>;
  try {
    parsed = parseMessagesArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    printUsage();
    return 1;
  }

  const [action] = parsed.positionals;
  if (parsed.values.help || !action || action === "help") {
    printUsage();
    return 0;
  }

  try {
    await (deps.initializeSettings ?? (() => settingsManager.initialize()))();
    const backend = (deps.getBackend ?? getBackend)();
    if (action === "status") {
      const conversationId =
        parsed.values.conversation || parsed.values["conversation-id"];
      if (!conversationId)
        throw new Error("Pass --conversation <id> to inspect message status.");
      console.log(
        JSON.stringify(
          await (deps.readMessageStatus ?? readMessageStatus)(
            conversationId,
            parsed.values.agent || parsed.values["agent-id"],
            backend,
          ),
          null,
          2,
        ),
      );
      return 0;
    }
    const searchMessages =
      deps.searchMessagesForBackend ?? searchMessagesForBackend;

    const renderUnknown = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (value === null || value === undefined) return "";
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    };

    const safeTypeLabel = (msg: TranscriptMessage): string =>
      msg.message_type || "unknown_message";

    const formatEntry = (msg: TranscriptMessage): string[] => {
      const timestamp = msg.date || "unknown-time";
      const type = safeTypeLabel(msg);

      if (type === "user_message") {
        const text = renderText(msg.content);
        return [`[${timestamp}] user`, text || "(empty)"];
      }

      if (type === "assistant_message") {
        const text = renderText(msg.content);
        return [`[${timestamp}] assistant`, text || "(empty)"];
      }

      if (type === "reasoning_message") {
        return [
          `[${timestamp}] reasoning`,
          msg.reasoning && msg.reasoning.length > 0 ? msg.reasoning : "(empty)",
        ];
      }

      if (type === "tool_call_message" || type === "approval_request_message") {
        const calls = Array.isArray(msg.tool_calls)
          ? msg.tool_calls
          : msg.tool_call
            ? [msg.tool_call]
            : [];

        if (calls.length === 0) {
          return [`[${timestamp}] ${type}`, "(no tool call payload)"];
        }

        return calls.flatMap((call) => {
          const header = `[${timestamp}] tool_call ${call.name || "unknown"} (${call.tool_call_id || "no-id"})`;
          const args = call.arguments ? call.arguments : "{}";
          return [header, args];
        });
      }

      if (type === "tool_return_message") {
        const returns = Array.isArray(msg.tool_returns)
          ? msg.tool_returns
          : [
              {
                tool_call_id: msg.tool_call_id,
                status: msg.status,
                tool_return: msg.tool_return,
                func_response: msg.func_response,
              },
            ];

        return returns.flatMap((ret) => {
          const header = `[${timestamp}] tool_return (${ret.tool_call_id || "no-id"}) status=${ret.status || "unknown"}`;
          const body = renderUnknown(ret.tool_return ?? ret.func_response);
          return [header, body || "(empty)"];
        });
      }

      const fallbackText =
        renderText(msg.content) || renderUnknown(msg.content) || "(no content)";
      return [`[${timestamp}] ${type}`, fallbackText];
    };

    const sortChronological = (
      messages: TranscriptMessage[],
    ): TranscriptMessage[] => {
      return [...messages].sort((a, b) => {
        const ta = a.date ? new Date(a.date).getTime() : 0;
        const tb = b.date ? new Date(b.date).getTime() : 0;
        return ta - tb;
      });
    };

    const fetchConversationMessages = async (
      conversationId: string,
      agentIdForDefault: string | undefined,
      pageLimit: number,
      maxPages: number,
    ): Promise<{ messages: TranscriptMessage[]; truncated: boolean }> => {
      const collected: TranscriptMessage[] = [];
      const seenIds = new Set<string>();
      let cursorBefore: string | undefined;
      let truncated = true;

      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const page = await backend.listConversationMessages(conversationId, {
          limit: pageLimit,
          order: "desc",
          ...(parsed.values["include-errors"] ? { include_err: true } : {}),
          ...(conversationId === "default" && agentIdForDefault
            ? { agent_id: agentIdForDefault }
            : {}),
          ...(cursorBefore ? { before: cursorBefore } : {}),
        });

        const items = pageItems<TranscriptMessage>(page);
        if (items.length === 0) {
          truncated = false;
          break;
        }

        let newItems = 0;
        for (const item of items) {
          const id = item.id;
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            collected.push(item);
            newItems += 1;
          }
        }

        cursorBefore = items[items.length - 1]?.id;

        if (newItems === 0 || items.length < pageLimit) {
          truncated = newItems === 0;
          break;
        }
      }

      return { messages: sortChronological(collected), truncated };
    };

    if (action === "search") {
      const query = parsed.values.query;
      if (!query || typeof query !== "string") {
        console.error("Missing required --query <text>.");
        return 1;
      }

      const allAgents = parsed.values["all-agents"] ?? false;
      const explicitAgentId =
        parsed.values.agent || parsed.values["agent-id"] || "";
      const agentId = getAgentId(
        parsed.values.agent,
        parsed.values["agent-id"],
      );
      const conversationId =
        parsed.values.conversation || parsed.values["conversation-id"];
      if (conversationId === "default") {
        if (!agentId) {
          console.error(
            'Conversation "default" requires an agent id. Set LETTA_AGENT_ID or pass --agent/--agent-id.',
          );
          return 1;
        }
        if (allAgents) {
          console.error(
            'Conversation "default" requires a single agent id; do not combine --all-agents with --conversation default.',
          );
          return 1;
        }
      }
      if (!allAgents && !agentId && !conversationId) {
        console.error(
          "Missing search scope. Set LETTA_AGENT_ID, pass --agent/--agent-id, pass --conversation, or use --all-agents.",
        );
        return 1;
      }
      const scopedAgentId =
        conversationId === "default"
          ? agentId
          : conversationId
            ? explicitAgentId || undefined
            : allAgents
              ? undefined
              : agentId || undefined;

      const searchBody = {
        query,
        search_mode:
          parseMode(parsed.values.mode) ??
          (backend.capabilities?.localModelCatalog ? "fts" : "hybrid"),
        start_date: parsed.values["start-date"],
        end_date: parsed.values["end-date"],
        limit: parseLimit(parsed.values.limit, 10),
        ...(scopedAgentId ? { agent_id: scopedAgentId } : {}),
        ...(typeof conversationId === "string"
          ? { conversation_id: conversationId }
          : {}),
      };

      const result = await searchMessages(searchBody);

      console.log(
        parsed.values.compact
          ? JSON.stringify(result.map(compactMessage))
          : JSON.stringify(result, null, 2),
      );
      return 0;
    }

    if (action === "list") {
      const agentId = getAgentId(
        parsed.values.agent,
        parsed.values["agent-id"],
      );
      const orderRaw = parsed.values.order;
      const order = parseOrder(orderRaw);
      if (orderRaw !== undefined && !order) {
        console.error(`Invalid --order "${orderRaw}". Use "asc" or "desc".`);
        return 1;
      }

      const conversationId =
        parsed.values.conversation ||
        parsed.values["conversation-id"] ||
        "default";
      if (conversationId === "default" && !agentId) {
        console.error(
          'Conversation "default" requires an agent id. Set LETTA_AGENT_ID or pass --agent/--agent-id.',
        );
        return 1;
      }
      const startDate = parsed.values["start-date"];
      const endDate = parsed.values["end-date"];
      const start = startDate ? Date.parse(startDate) : -Infinity;
      const end = endDate ? Date.parse(endDate) : Infinity;
      if (!(start <= end)) {
        console.error(
          "Invalid message date range. Use ISO dates with start <= end.",
        );
        return 1;
      }

      const limit = Math.max(1, parseLimit(parsed.values.limit, 20));
      const maxPages = Math.max(1, parseLimit(parsed.values["max-pages"], 200));
      const ascending = order === "asc";
      let after = parsed.values.after;
      let before = parsed.values.before;
      const filtered: TranscriptMessage[] = [];
      const seenIds = new Set<string>();
      for (let index = 0; index < maxPages; index++) {
        const pageSize =
          startDate || endDate ? 200 : Math.min(200, limit - filtered.length);
        const listBody = {
          ...(parsed.values["include-errors"] ? { include_err: true } : {}),
          limit: pageSize,
          after,
          before,
          order: order ?? "desc",
        };
        const response =
          conversationId === "default"
            ? await backend.listAgentMessages(agentId, {
                conversation_id: "default",
                ...listBody,
              })
            : await backend.listConversationMessages(conversationId, listBody);

        const items = pageItems<TranscriptMessage>(response);
        const cursor = items.at(-1)?.id;
        const stalled =
          !cursor ||
          cursor === (ascending ? after : before) ||
          seenIds.has(cursor);
        let pastWindow = false;
        for (const item of items) {
          if (item.id && seenIds.has(item.id)) continue;
          if (item.id) seenIds.add(item.id);
          if ((startDate || endDate) && item.date) {
            const time = Date.parse(item.date);
            if (ascending ? time > end : time < start) {
              pastWindow = true;
              break;
            }
            if (!(time >= start && time <= end)) continue;
          }
          filtered.push(item);
          if (filtered.length === limit) break;
        }
        if (pastWindow || filtered.length === limit || items.length < pageSize)
          break;
        if (stalled || index + 1 === maxPages) {
          console.error(
            stalled
              ? "Warning: messages list truncated because the cursor did not advance."
              : `Warning: messages list truncated at --max-pages ${maxPages}. Increase --max-pages to scan further.`,
          );
          break;
        }
        if (ascending) after = cursor;
        else before = cursor;
      }

      const ordered = sortChronological(filtered);
      console.log(
        parsed.values.compact
          ? JSON.stringify(ordered.map(compactMessage))
          : JSON.stringify(ordered, null, 2),
      );
      return 0;
    }

    if (action === "transcript") {
      const conversationId =
        parsed.values.conversation || parsed.values["conversation-id"];

      if (!conversationId || typeof conversationId !== "string") {
        console.error(
          "Missing conversation id. Pass --conversation <id> or --conversation-id <id>.",
        );
        return 1;
      }

      const agentId = getAgentId(
        parsed.values.agent,
        parsed.values["agent-id"],
      );

      if (conversationId === "default" && !agentId) {
        console.error(
          'Conversation "default" requires an agent id. Set LETTA_AGENT_ID or pass --agent/--agent-id.',
        );
        return 1;
      }

      const pageLimit = Math.max(1, parseLimit(parsed.values.limit, 100));
      const maxPages = Math.max(1, parseLimit(parsed.values["max-pages"], 200));
      const outputPathRaw = parsed.values.out || parsed.values.output;
      const outputPath = outputPathRaw
        ? resolve(process.cwd(), outputPathRaw)
        : undefined;

      const { messages, truncated } = await fetchConversationMessages(
        conversationId,
        agentId || undefined,
        pageLimit,
        maxPages,
      );

      const transcript = messages
        .flatMap((msg) => formatEntry(msg))
        .join("\n\n")
        .trim();

      if (outputPath) {
        await writeFile(outputPath, `${transcript}\n`, "utf-8");
      }

      console.log(
        JSON.stringify(
          {
            conversation_id: conversationId,
            agent_id: agentId || null,
            message_count: messages.length,
            truncated,
            ...(outputPath ? { output_path: outputPath } : { transcript }),
          },
          null,
          2,
        ),
      );
      return 0;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  console.error(`Unknown action: ${action}`);
  printUsage();
  return 1;
}
